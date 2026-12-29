/** Ledger, limiter, cache and admin API defects, each reproduced through the code that serves it. */
import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"

import { usageSummary } from "../../lib/admin/catalog.ts"
import { schedulerHealth } from "../../lib/admin/health.ts"
import { MAX_OWN_KEYS } from "../../lib/admin/me.ts"
import { handleAdminRequest } from "../../lib/admin/router.ts"
import { CSRF_HEADER, SESSION_COOKIE, createSession } from "../../lib/admin/session.ts"
import { countTokens, createChannel, createToken, createUser, getUser, listChannels, listTokens, rotateToken, updateUser } from "../../lib/admin/store.ts"
import { authenticate } from "../../lib/auth/authenticate.ts"
import { reconcileQuota } from "../../lib/cron/jobs.ts"
import type { Database } from "../../lib/db/driver.ts"
import { modelPricing, quotaJournal, redemptionCodes, setDb, usageRollups } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { UsageRollupDoc, UserDoc } from "../../lib/db/types.ts"
import { getModelPricing } from "../../lib/pricing/index.ts"
import { finalizeQuota, reserveQuota } from "../../lib/quota/index.ts"
import { enforceRequestLimits } from "../../lib/ratelimit/index.ts"
import { isDegraded, redisCommand, setRedis } from "../../lib/redis/client.ts"
import { K } from "../../lib/redis/keys.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { MongoCoordinator } from "../../lib/redis/mongo.ts"
import { selectChannel } from "../../lib/routing/index.ts"

const originalFetch = globalThis.fetch
const originalNow = Date.now
const environment = { ...process.env }

beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	Object.assign(process.env, {
		NODE_ENV: "test", SESSION_SECRET: "control-ledger-session-fixture", KEY_PEPPER: "control-ledger-pepper-fixture",
		IP_HASH_SECRET: "control-ledger-ip-fixture", CHANNEL_KEY_MASTER: "control-ledger-master-0123456789abcdef",
		MIN_AUTH_LATENCY_MS: "0", PUBLIC_BASE_URL: "https://gateway.test", DEFAULT_RPM: "60", DEFAULT_IP_RPM: "0",
	})
})

afterEach(() => {
	globalThis.fetch = originalFetch
	Date.now = originalNow
	setRedis(null)
	for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
	Object.assign(process.env, environment)
})

const signedIn = (key: string) => authenticate(new Request("https://gateway.test/v1/models", { headers: { authorization: `Bearer ${key}` } }))

async function customer(name: string, quota = 1_000_000) {
	const user = await createUser({ username: name, quota })
	const { key, token } = await createToken({ userId: user._id, unlimitedQuota: true })
	return { user, key, token, identity: (await signedIn(key)).identity }
}

async function as(user: UserDoc, method: string, path: string, body?: unknown) {
	const session = await createSession(user)
	const response = await handleAdminRequest(new Request(`https://gateway.test/api/admin/${path}`, {
		method,
		headers: {
			"content-type": "application/json", origin: "https://gateway.test",
			cookie: `${SESSION_COOKIE}=${session.token}`, [CSRF_HEADER]: session.csrf,
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	}), path.split("/"))
	return { status: response.status, body: (await response.json()) as Record<string, any> }
}

const channel = (name: string, more: Record<string, unknown> = {}) =>
	createChannel({ name, type: "openai", baseUrl: "https://api.example.com", keys: ["sk-upstream-fixture"], models: ["gpt-4o"], ...more })

test("one caller's absurdly long model name does not stop everybody else's requests", async () => {
	const { identity } = await customer("bystander")
	setRedis(new MongoCoordinator())
	await getModelPricing("m".repeat(600))
	assert.equal(isDegraded(), false)
	assert.equal((await reserveQuota(identity, "bystander-request", 10)).reserved, 10)
	// A list entry over the size limit is refused as well, and is no outage either.
	await assert.rejects(redisCommand(["RPUSH", K.usageBuffer(), "x".repeat(1024 * 1024 + 1)]))
	assert.equal(isDegraded(), false)
})

test("groups written in another alphabet do not share a routing cache entry", async () => {
	const first = await channel("first", { groups: ["друзі"] })
	const second = await channel("second", { groups: ["робот"] })
	assert.equal((await selectChannel({ group: "друзі", model: "gpt-4o" })).channel._id, first._id)
	assert.equal((await selectChannel({ group: "робот", model: "gpt-4o" })).channel._id, second._id)
	assert.notEqual(K.ability("default", "a/b:c"), K.ability("default", "a_b/c"))
	assert.notEqual(K.ability("default", "x".repeat(150) + "1"), K.ability("default", "x".repeat(150) + "2"))
	// Ordinary ids keep the key they have, so nothing in the store is orphaned.
	assert.equal(K.user("0123456789abcdef"), "usr:0123456789abcdef")
})

test("the scheduler's last runs are readable when coordination is Upstash", async () => {
	setRedis(null)
	Object.assign(process.env, {
		COORDINATION_BACKEND: "upstash", UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "upstash-fixture",
	})
	const run = (ok: boolean) => JSON.stringify({ at: "2026-12-29T10:00:00.000Z", ok, elapsedMs: 5 })
	// Redis answers HGETALL with a flat list, and Upstash's REST API passes that on.
	globalThis.fetch = (async () => Response.json({ result: ["rollup", run(false), "flush-usage", run(true)] })) as typeof fetch
	const health = await schedulerHealth()
	assert.deepEqual(health.failing, ["rollup"])
	assert.deepEqual(health.jobs.map((job) => job.name).sort(), ["flush-usage", "rollup"])
})

test("an account's own request limit holds across all of its keys", async () => {
	const { user, key } = await customer("limited")
	await updateUser(user._id, { rpmLimit: 3 })
	const { key: other } = await createToken({ userId: user._id, unlimitedQuota: true })
	const outcomes: string[] = []
	for (const used of [key, other, key, other, key, other]) {
		const { identity } = await signedIn(used)
		outcomes.push(await enforceRequestLimits(identity, "").then(() => "ok", () => "refused"))
	}
	assert.equal(outcomes.filter((outcome) => outcome === "ok").length, 3)
})

/** Every read and write fails while `down`, the way an unreachable cluster does. */
function interruptible(): Database & { down: boolean } {
	const inner = new MemoryDatabase()
	const db = {
		down: false, kind: inner.kind,
		collection: (name: string) => inner.collection(name),
		transaction: (work: (tx: Database) => Promise<unknown>) =>
			db.down ? Promise.reject(new Error("no primary")) : inner.transaction(work),
		listCollections: () => inner.listCollections(), ping: () => inner.ping(), close: () => inner.close(),
	}
	return db as unknown as Database & { down: boolean }
}

test("a free request settled during a database outage still counts once it is replayed", async () => {
	const db = interruptible()
	setDb(db)
	const { user, identity } = await customer("free")
	await reserveQuota(identity, "free-1", 50)
	db.down = true
	await finalizeQuota(identity, "free-1", 0)
	db.down = false
	await reconcileQuota()
	const after = await getUser(user._id)
	assert.equal(after.quota, 1_000_000)
	assert.equal(after.requestCount, 1)
	assert.equal((await (await quotaJournal()).findOne({ _id: "free-1" }))?.kind, "settle")
})

test("a long queue of delayed settlements is worked off, however far away the database is", async () => {
	const inner = new MemoryDatabase()
	setDb(inner)
	const { user, identity } = await customer("backlog")
	const total = 300
	for (let i = 0; i < total; i++) {
		await reserveQuota(identity, `late-${i}`, 10)
		await redisCommand(["RPUSH", K.quotaSettlementBuffer(), JSON.stringify({
			requestId: `late-${i}`, userId: identity.userId, tokenId: identity.tokenId, actual: 4,
		})])
	}
	// Half a second per transaction: six round trips to another continent.
	let clock = originalNow()
	Date.now = () => clock
	setDb({
		kind: inner.kind, collection: (name: string) => inner.collection(name),
		transaction: (work: (tx: Database) => Promise<unknown>) => { clock += 500; return inner.transaction(work) },
		listCollections: () => inner.listCollections(), ping: () => inner.ping(), close: () => inner.close(),
	} as Database)
	const { replayed } = await reconcileQuota()
	assert.equal(replayed, total)
	assert.equal(await redisCommand(["LLEN", K.quotaSettlementBuffer()]), 0)
	assert.equal((await getUser(user._id)).quota, 1_000_000 - total * 4)
})

test("credit codes need a readable count and amount", async () => {
	const root = await createUser({ username: "boss", role: "root" })
	for (const body of [
		{ count: "many", quota: 100 }, { count: [], quota: 100 },
		{ count: 2 }, { count: 2, quota: "" }, { count: 2, quota: null },
	]) {
		const reply = await as(root, "POST", "redemption", body)
		assert.equal(reply.status, 400, JSON.stringify(body))
	}
	assert.equal(await (await redemptionCodes()).countDocuments({}), 0)
	assert.equal((await as(root, "POST", "redemption", { count: "2", quota: "100" })).body.codes.length, 2)
	assert.equal((await as(root, "POST", "redemption", { quota: 100 })).body.codes.length, 1)
})

test("paging through channels and keys shows each one once, however many share a priority or a moment", async () => {
	const db = new MemoryDatabase()
	const collection = db.collection.bind(db)
	// MongoDB returns rows with equal sort keys in any order, and in a different one per page.
	db.collection = ((name: string) => new Proxy(collection(name), { get: (target, property) => {
		if (!["channels", "tokens"].includes(name) || property !== "find") return Reflect.get(target, property)
		return async (filter: Record<string, unknown>, options: { sort?: Record<string, 1 | -1>; limit?: number; skip?: number } = {}) => {
			const rows = (await target.find(filter)) as Array<Record<string, any>>
			const skip = options.skip ?? 0, turn = skip % (rows.length || 1)
			const mixed = [...rows.slice(turn), ...rows.slice(0, turn)]
			mixed.sort((left, right) => {
				for (const [field, way] of Object.entries(options.sort ?? {})) {
					if (left[field] < right[field]) return -way
					if (left[field] > right[field]) return way
				}
				return 0
			})
			return mixed.slice(skip, skip + (options.limit ?? mixed.length))
		}
	} })) as typeof db.collection
	setDb(db)
	const owner = await createUser({ username: "owner" })
	const RealDate = globalThis.Date
	const moment = RealDate.now()
	// Keys made by a script easily share a millisecond.
	globalThis.Date = class extends RealDate { constructor(...given: [any?]) { super(given.length ? given[0] : moment) } } as DateConstructor
	try {
		for (let index = 0; index < 12; index += 1) await createToken({ userId: owner._id, name: "key" + index })
	} finally {
		globalThis.Date = RealDate
	}
	for (let index = 0; index < 12; index += 1) await channel("channel" + index)
	const pages = async (list: (options: { limit: number; skip: number }) => Promise<Array<{ _id: string }>>) => {
		const seen = new Set<string>()
		for (let skip = 0; skip < 12; skip += 5) for (const row of await list({ limit: 5, skip })) seen.add(row._id)
		return seen.size
	}
	assert.equal(await pages(listChannels), 12)
	assert.equal(await pages((options) => listTokens(undefined, options)), 12)
})

test("two people replacing the same key at once never both get told theirs works", async () => {
	const { token } = await customer("rotated")
	const results = await Promise.allSettled([rotateToken(token._id), rotateToken(token._id)])
	const given = results.flatMap((result) => (result.status === "fulfilled" ? [result.value.key] : []))
	assert.ok(given.length >= 1)
	for (const key of given) await signedIn(key)
})

test("a cache time of zero switches the cache off instead of keeping entries forever", async () => {
	process.env.PRICING_CACHE_TTL_SEC = "0"
	process.env.AFFINITY_TTL_SEC = "0"
	const redis = new MemoryRedis()
	setRedis(redis)
	await getModelPricing("gpt-4o")
	await (await modelPricing()).insertOne({ _id: "gpt-4o", modelRatio: 7, completionRatio: 1, usageSemantic: "inclusive", source: "manual", updatedAt: new Date() })
	assert.equal((await getModelPricing("gpt-4o")).modelRatio, 7)
	await channel("sticky")
	await selectChannel({ group: "default", model: "gpt-4o", affinityHash: "conversation" })
	assert.deepEqual(redis.keys("aff:*"), [])
})

test("many key requests at the same moment stay within the number of keys a person may have", async () => {
	const staff = await createUser({ username: "staff", role: "admin" })
	const replies = await Promise.all(Array.from({ length: MAX_OWN_KEYS + 10 }, () => as(staff, "POST", "me/keys", { name: "app" })))
	assert.equal(await countTokens(staff._id), MAX_OWN_KEYS)
	const made = replies.filter((reply) => reply.status === 201)
	assert.equal(made.length, MAX_OWN_KEYS)
	for (const reply of made) await signedIn(reply.body.key)
})

test("a busy month's totals include every hour, not just the first hundred thousand rows", async () => {
	const rows: UsageRollupDoc[] = []
	for (let index = 0; index < 100_800; index++) {
		const hour = index % 48
		const scope = index % 3 === 0 ? "user" : "channel"
		rows.push({
			_id: String(index), scope, key: `${scope}${index % 7}`,
			bucket: `2025-11-0${1 + Math.floor(hour / 24)}T${String(hour % 24).padStart(2, "0")}`,
			requests: 1, errors: 0, quota: 2, promptTokens: 0, completionTokens: 0, updatedAt: new Date(),
		})
	}
	await (await usageRollups()).insertMany(rows)
	const summary = await usageSummary("202511")
	assert.equal(summary.requests, 33_600)
	assert.equal(summary.quota, 67_200)
	assert.equal(summary.daily[0].requests + summary.daily[1].requests, 33_600)
	assert.equal(Object.values(summary.byChannel).reduce((sum, entry) => sum + entry.requests, 0), 67_200)
})
