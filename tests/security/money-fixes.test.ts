/**
 * Regression tests for the money, limits, storage and scheduler review. Each
 * one fails on the code before the fix it covers.
 */
import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"

process.env.CHANNEL_KEY_MASTER = "money-master-fixture-0123456789abcdef"
process.env.KEY_PEPPER = "money-pepper-fixture"
process.env.IP_HASH_SECRET = "money-ip-fixture"
process.env.MIN_AUTH_LATENCY_MS = "0"

import { deletePricing, upsertGroupRatio, upsertPricing } from "../../lib/admin/catalog.ts"
import { createChannel, createToken, createUser } from "../../lib/admin/store.ts"
import type { Database } from "../../lib/db/driver.ts"
import { modelPricing, setDb, tasks, tokens, usageLogs, usageRollups, users } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { handleBillingSubscription } from "../../lib/relay/dashboard.ts"
import { expireTokens, rollupUsage } from "../../lib/cron/jobs.ts"
import { getModelPricing, resolvePricing } from "../../lib/pricing/index.ts"
import { createTask, markSubmitted, updateTask } from "../../lib/tasks/index.ts"
import { pollDueTasks } from "../../lib/tasks/poll.ts"
import { handleTaskSubmit } from "../../lib/tasks/submit.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import { authenticate } from "../../lib/auth/authenticate.ts"
import { finalizeQuota, releaseQuota, reserveQuota } from "../../lib/quota/index.ts"
import { computeQuota } from "../../lib/usage/billing.ts"
import { EMPTY_USAGE, normalizeUsage } from "../../lib/usage/measure.ts"
import { flushUsageBuffer, pendingUsageCount, recordUsage } from "../../lib/usage/index.ts"
import type { UsageRecordInput } from "../../lib/usage/index.ts"

const originalFetch = globalThis.fetch
beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	setDnsResolver(async () => ["8.8.8.8"])
})
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

function usageInput(overrides: Partial<UsageRecordInput> = {}): UsageRecordInput {
	return {
		requestId: "req-1", userId: "u1", tokenId: "t1", channelId: "c1", group: "default",
		model: "gpt-4o", mappedModel: "gpt-4o", billedModel: "gpt-4o", endpoint: "chat", dialect: "openai",
		stream: false, quota: 10, elapsedMs: 1, status: "success", httpStatus: 200, ipHash: "",
		...overrides,
	}
}

/**
 * MongoDB aborts any transaction older than 60 seconds. This wraps the twin
 * in a clock that advances one round trip per operation, so a transaction
 * that grows with the backlog fails here the way it does on a real cluster.
 */
function distantDatabase(roundTripMs: number): Database {
	const inner = new MemoryDatabase()
	const within = (tx: Database): Database => {
		let spent = 0
		return {
			kind: tx.kind,
			collection: (name: string) => new Proxy(tx.collection(name), {
				get(target, property) {
					const value = Reflect.get(target, property) as unknown
					if (typeof value !== "function") return value
					return (...args: unknown[]) => {
						spent += roundTripMs
						if (spent > 60_000) throw new Error("Transaction has been aborted.")
						return value(...args)
					}
				},
			}),
			transaction: (work: (db: Database) => Promise<unknown>) => work(tx),
			listCollections: () => tx.listCollections(),
			ping: () => tx.ping(),
			close: () => tx.close(),
		} as Database
	}
	return {
		kind: inner.kind,
		collection: (name: string) => inner.collection(name),
		transaction: (work: (db: Database) => Promise<unknown>) => inner.transaction((tx) => work(within(tx))),
		listCollections: () => inner.listCollections(),
		ping: () => inner.ping(),
		close: () => inner.close(),
	} as Database
}

test("a full usage batch drains even when the database is a continent away", async () => {
	setDb(distantDatabase(90))
	const createdAt = new Date("2026-12-31T23:59:59.500Z")
	for (let i = 0; i < 500; i++) {
		await recordUsage(usageInput({
			requestId: `far-${i}`, userId: `u${i % 7}`, status: i % 10 ? "success" : "error", createdAt,
		}))
	}
	// A duplicate delivery inside the same batch still counts once.
	await recordUsage(usageInput({ requestId: "far-0", userId: "u0", status: "error", createdAt }))

	assert.equal(await flushUsageBuffer(501), 501)
	assert.equal(await pendingUsageCount(), 0)
	assert.equal(await (await usageLogs("202612")).countDocuments({}), 500)
	const total = await (await usageRollups()).findOne({ _id: "global:all:2026-12-31T23" })
	assert.equal(total?.requests, 500)
	assert.equal(total?.errors, 50)
	assert.equal(total?.quota, 5000)
	const one = await (await usageRollups()).findOne({ _id: "user:u0:2026-12-31T23" })
	assert.equal(one?.requests, 72)
})

test("a discount saved for the default group is applied to its bills", async () => {
	await upsertGroupRatio({ group: "default", ratio: 0.5 })
	const { pricing, groupRatio } = await resolvePricing("gpt-4o", "default")
	assert.equal(groupRatio, 0.5)
	assert.equal(computeQuota({ ...EMPTY_USAGE, promptTokens: 1000 }, pricing, groupRatio).quota, 625)
})

test("a group that pays 0% is free, not charged full price", async () => {
	await upsertGroupRatio({ group: "friends", ratio: 0 })
	const { pricing, groupRatio } = await resolvePricing("gpt-4o", "friends")
	assert.equal(computeQuota({ ...EMPTY_USAGE, promptTokens: 1000 }, pricing, groupRatio).quota, 0)
	// Nonsense is still full price, never free.
	assert.equal(computeQuota({ ...EMPTY_USAGE, promptTokens: 1000 }, pricing, NaN).quota, 1250)
	assert.equal(computeQuota({ ...EMPTY_USAGE, promptTokens: 1000 }, pricing, -1).quota, 1250)
})

test("spoken output is billed at the audio rate only, not as text as well", async () => {
	// completion_tokens already contains the audio tokens.
	const usage = normalizeUsage({
		prompt_tokens: 0, completion_tokens: 100, completion_tokens_details: { audio_tokens: 80 },
	})
	// 20 text at $10/1M plus 80 audio at $80/1M.
	assert.equal(computeQuota(usage, await getModelPricing("gpt-4o"), 1).quota, 3300)
})

test("audio on a model without an audio price costs the text rate, not nothing", async () => {
	const usage = normalizeUsage({
		prompt_tokens: 1000, completion_tokens: 100,
		prompt_tokens_details: { audio_tokens: 900 }, completion_tokens_details: { audio_tokens: 100 },
	})
	// gemini-2.5-flash: 1000 in at $0.30/1M and 100 out at $2.50/1M.
	assert.equal(computeQuota(usage, await getModelPricing("google/gemini-2.5-flash"), 1).quota, 275)

	// The operator's own text price moves it, and a free model stays free.
	await upsertPricing({ model: "house-voice", modelRatio: 2, completionRatio: 3 })
	assert.equal(computeQuota(usage, await getModelPricing("house-voice"), 1).quota, 2600)
	await upsertPricing({ model: "house-free", modelRatio: 0, completionRatio: 0 })
	assert.equal(computeQuota(usage, await getModelPricing("house-free"), 1).quota, 0)
	// An explicit audio price still wins, zero included.
	await upsertPricing({ model: "house-audio", modelRatio: 2, completionRatio: 3, audioRatio: 0, audioCompletionRatio: 0 })
	assert.equal(computeQuota(usage, await getModelPricing("house-audio"), 1).quota, 200)
})

test("web searches Anthropic ran for a request are on its bill", async () => {
	const usage = normalizeUsage({
		input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 3, web_fetch_requests: 1 },
	})
	assert.deepEqual(usage.toolCalls, { web_search: 3 })
	const bill = computeQuota(usage, await getModelPricing("claude-sonnet-4"), 1, "claude-sonnet-4")
	// $0.0045 of tokens and three searches at $10 per thousand.
	assert.equal(bill.quota, 2250 + 15_000)
	assert.deepEqual(normalizeUsage({ input_tokens: 1, output_tokens: 1 }).toolCalls, {})
})

/** A charged, submitted job that is due for a poll. */
async function dueJob(quota = 500) {
	const user = await createUser({ username: "member", quota: 1000 })
	const { token } = await createToken({ userId: user._id, quota: 1000, unlimitedQuota: false })
	const channel = await createChannel({
		name: "suno", type: "suno", baseUrl: "https://provider.example", keys: ["opaque-task-provider-fixture"],
	})
	const task = await createTask({
		platform: "suno", action: "generate", userId: user._id, tokenId: token._id, channelId: channel._id, model: "suno", quota,
	})
	await markSubmitted(task.taskId, "upstream-job")
	const due = () => updateTask(task.taskId, { nextPollAt: new Date(0) })
	await due()
	return {
		due,
		stored: async () => (await (await tasks()).findOne({ taskId: task.taskId }))!,
		balance: async () => (await (await users()).findOne({ _id: user._id }))!.quota,
		tokenBalance: async () => (await (await tokens()).findOne({ _id: token._id }))!.quota,
	}
}

test("a refund that hits a database error is retried by the next poll, not lost", async () => {
	const db = new MemoryDatabase()
	setDb(db)
	const job = await dueJob()
	globalThis.fetch = async () => Response.json({ status: "failed", message: "render error" })

	const transaction = db.transaction.bind(db)
	db.transaction = async () => { throw new Error("injected write failure") }
	await pollDueTasks()
	assert.equal(await job.balance(), 1000)

	db.transaction = transaction
	await job.due()
	await pollDueTasks()
	assert.equal((await job.stored()).status, "failure")
	assert.equal((await job.stored()).failReason, "render error")
	assert.equal(await job.balance(), 1500)
	assert.equal(await job.tokenBalance(), 1500)

	// And only once.
	await job.due()
	await pollDueTasks()
	assert.equal(await job.balance(), 1500)
})

test("a slow poll cannot reopen a job another run already closed and refunded", async () => {
	const job = await dueJob()
	const answers: Array<(response: Response) => void> = []
	globalThis.fetch = () => new Promise<Response>((resolve) => { answers.push(resolve) })
	const waitFor = async (count: number) => {
		while (answers.length < count) await new Promise((resolve) => setTimeout(resolve, 1))
	}

	const slow = pollDueTasks()
	await waitFor(1)
	const quick = pollDueTasks()
	await waitFor(2)
	answers[1](Response.json({ status: "failed" }))
	assert.equal((await quick).failed, 1)
	assert.equal(await job.balance(), 1500)

	answers[0](Response.json({ status: "processing", progress: "40%" }))
	await slow
	assert.equal((await job.stored()).status, "failure")
})

test("a prompt Midjourney refuses with HTTP 200 is a failed job and costs nothing", async () => {
	const user = await createUser({ username: "artist", quota: 100_000 })
	const { key } = await createToken({ userId: user._id, unlimitedQuota: true })
	await createChannel({ name: "mj", type: "midjourney", baseUrl: "https://provider.example", keys: ["opaque-task-provider-fixture"] })
	await upsertPricing({ model: "midjourney", modelRatio: 0, completionRatio: 0, perCallQuota: 40_000 })
	const imagine = () => handleTaskSubmit(new Request("https://gateway.test/mj/submit/imagine", {
		method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{\"prompt\":\"x\"}",
	}), { platform: "midjourney", action: "imagine", path: "/mj/submit/imagine" })
	const balance = async () => (await (await users()).findOne({ _id: user._id }))?.quota

	// The proxy's own refusal codes: 23 queue full, 24 banned prompt.
	globalThis.fetch = async () => Response.json({ code: 24, description: "banned prompt", properties: { bannedWord: "x" } })
	const refused = await imagine()
	assert.equal((await refused.json() as { code: number }).code, 24)
	assert.equal(await balance(), 100_000)
	const [task] = await (await tasks()).find({})
	assert.equal(task.status, "failure")
	assert.equal(task.failReason, "banned prompt")
	await flushUsageBuffer()
	const [row] = await (await usageLogs()).find({})
	assert.equal(row.quota, 0)
	assert.equal(row.status, "error")

	// 1 accepted and 22 queued both carry a job id and are charged.
	for (const code of [1, 22]) {
		globalThis.fetch = async () => Response.json({ code, description: "ok", result: `job-${code}` })
		assert.equal((await imagine()).status, 200)
	}
	assert.equal(await balance(), 20_000)
})

test("one failed price lookup does not put the list price in the cache", async () => {
	const db = new MemoryDatabase()
	setDb(db)
	await upsertPricing({ model: "gpt-4o", modelRatio: 99, completionRatio: 2 })
	const collection = db.collection.bind(db)
	db.collection = () => { throw new Error("injected database error") }
	assert.equal((await getModelPricing("gpt-4o")).modelRatio, 1.25)
	db.collection = collection
	assert.equal((await getModelPricing("gpt-4o")).modelRatio, 99)
})

test("dropping a leftover price row does not drop the live price beside it", async () => {
	await upsertPricing({ model: "gpt-4o", modelRatio: 99, completionRatio: 2 })
	// Rows saved before names were normalised are still listed under theirs.
	await (await modelPricing()).insertOne({
		_id: "openai/gpt-4o", modelRatio: 1, completionRatio: 1, usageSemantic: "inclusive", source: "manual", updatedAt: new Date(),
	})
	await deletePricing("openai/gpt-4o")
	assert.deepEqual((await (await modelPricing()).find({})).map((row) => row._id), ["gpt-4o"])
	assert.equal((await getModelPricing("gpt-4o")).modelRatio, 99)
	// Any spelling still removes the one row that is left.
	await deletePricing("openai/gpt-4o")
	assert.equal((await getModelPricing("gpt-4o")).modelRatio, 1.25)
})

test("the billing endpoint reports what a key can really spend", async () => {
	const user = await createUser({ username: "customer", quota: 2_500_000 })
	const room = async (token: Record<string, unknown>) => {
		const { key } = await createToken({ userId: user._id, ...token })
		const response = await handleBillingSubscription(new Request("https://gateway.test/v1/dashboard/billing/subscription", {
			headers: { authorization: `Bearer ${key}` },
		}))
		return ((await response.json()) as { hard_limit_usd: number }).hard_limit_usd
	}
	// A key without its own cap still stops at the account's $5.
	assert.equal(await room({ unlimitedQuota: true }), 5)
	// A capped key stops at whichever runs out first.
	assert.equal(await room({ unlimitedQuota: false, quota: 500_000 }), 1)
	assert.equal(await room({ unlimitedQuota: false, quota: 50_000_000 }), 5)
})

test("a key extended while the expiry job runs stays enabled", async () => {
	const db = new MemoryDatabase()
	setDb(db)
	const { token } = await createToken({ userId: (await createUser({ username: "late" }))._id, expiresAt: new Date(Date.now() - 1000) })
	const collection = db.collection.bind(db)
	db.collection = ((name: string) => {
		const target = collection(name)
		if (name !== "tokens") return target
		return new Proxy(target, {
			get: (inner, property) => property !== "find" ? Reflect.get(inner, property) : async (filter: Record<string, unknown>) => {
				const rows = await inner.find(filter)
				await inner.updateOne({ _id: token._id }, { $set: { expiresAt: new Date(Date.now() + 86_400_000) } })
				return rows
			},
		})
	}) as typeof db.collection
	assert.equal((await expireTokens()).expired, 0)
	assert.equal((await (await tokens()).findOne({ _id: token._id }))?.status, "enabled")
})

test("the monthly rollup counts accounts, not account-hours", async () => {
	const month = new Date().toISOString().slice(0, 7)
	for (const [requestId, userId, hour] of [["a", "u1", "00"], ["b", "u1", "01"], ["c", "u2", "01"]]) {
		await recordUsage(usageInput({ requestId, userId, createdAt: new Date(`${month}-01T${hour}:30:00Z`) }), { buffered: false })
	}
	const result = await rollupUsage()
	assert.equal(result.accounts, 2)
	assert.equal(result.requests, 3)
})

test("a /v1/videos job is polled where that API answers, and its error is kept", async () => {
	const user = await createUser({ username: "director", quota: 100_000 })
	const { key } = await createToken({ userId: user._id, unlimitedQuota: true })
	await createChannel({ name: "video", type: "video", baseUrl: "https://provider.example", keys: ["opaque-task-provider-fixture"] })
	let answer: Record<string, unknown> = { id: "video_1", object: "video", status: "queued", progress: 0 }
	globalThis.fetch = async (url, init) => {
		const path = new URL(String(url)).pathname
		const known = init?.method === "POST" ? path === "/v1/videos" : path === "/v1/videos/video_1"
		return known ? Response.json(answer) : Response.json({ error: { message: "not found" } }, { status: 404 })
	}
	const submit = async () => {
		const response = await handleTaskSubmit(new Request("https://gateway.test/v1/videos", {
			method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{\"prompt\":\"x\"}",
		}), { platform: "video", action: "generate", path: "/v1/videos" })
		const { task_id: taskId } = await response.json() as { task_id: string }
		await updateTask(taskId, { nextPollAt: new Date(0) })
		return async () => (await (await tasks()).findOne({ taskId }))!
	}

	const done = await submit()
	answer = { id: "video_1", object: "video", status: "completed", progress: 100 }
	await pollDueTasks()
	assert.equal((await done()).status, "success")

	const failed = await submit()
	answer = { id: "video_1", object: "video", status: "failed", error: { code: "blocked", message: "moderation blocked it" } }
	await pollDueTasks()
	assert.equal((await failed()).status, "failure")
	assert.equal((await failed()).failReason, "moderation blocked it")
})

test("a request served for free still counts as a request", async () => {
	const user = await createUser({ username: "guest", quota: 10_000 })
	const { key } = await createToken({ userId: user._id, unlimitedQuota: true })
	const { identity } = await authenticate(new Request("https://gateway.test/v1/models", { headers: { authorization: `Bearer ${key}` } }))
	const stored = async () => (await (await users()).findOne({ _id: user._id }))!
	await reserveQuota(identity, "free", 1000)
	assert.equal((await finalizeQuota(identity, "free", 0)).applied, true)
	assert.deepEqual([(await stored()).requestCount, (await stored()).quota, (await stored()).usedQuota], [1, 10_000, 0])
	// One that never reached a provider does not.
	await reserveQuota(identity, "failed", 1000)
	await releaseQuota(identity, "failed")
	assert.deepEqual([(await stored()).requestCount, (await stored()).quota], [1, 10_000])
})
