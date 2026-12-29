/**
 * The money, usage and job fixes against a real replica set: write conflicts,
 * upsert races and bulk writes inside transactions behave differently from
 * the in-memory twin, so these are proven here as well.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { MongoClient } from "mongodb"
import { closeMongo, connectMongo } from "../../lib/db/mongo.ts"
import { channelKeys, channels, modelPricing, setDb, tasks, tokens, usageLogs, usageRollups, users } from "../../lib/db/index.ts"
import { deletePricing, upsertPricing } from "../../lib/admin/catalog.ts"
import { createToken, createUser } from "../../lib/admin/store.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { MongoCoordinator } from "../../lib/redis/mongo.ts"
import { createTask, failTask, refundFailedTask, updateOpenTask } from "../../lib/tasks/index.ts"
import { buildUsageLog, flushUsageBuffer, pendingUsageCount, persist, recordUsage } from "../../lib/usage/index.ts"
import type { UsageRecordInput } from "../../lib/usage/index.ts"

const uri = process.env.MONGODB_TEST_URI

function usageInput(overrides: Partial<UsageRecordInput> = {}): UsageRecordInput {
	return {
		requestId: "req-1", userId: "u1", tokenId: "t1", channelId: "c1", group: "default",
		model: "gpt-4o", mappedModel: "gpt-4o", billedModel: "gpt-4o", endpoint: "chat", dialect: "openai",
		stream: false, quota: 10, elapsedMs: 1, status: "success", httpStatus: 200, ipHash: "",
		...overrides,
	}
}

test("money and storage on a real replica set", { skip: !uri }, async (t) => {
	assert.match(uri!, /^mongodb:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//, "integration tests are loopback-only")
	const databaseName = `money_test_${randomUUID().replace(/-/g, "")}`
	Object.assign(process.env, { NODE_ENV: "test", MONGODB_URI: uri, MONGODB_DB: databaseName })
	process.env.KEY_PEPPER = "integration-pepper-fixture"
	process.env.IP_HASH_SECRET = "integration-ip-fixture"
	process.env.MIN_AUTH_LATENCY_MS = "0"
	const db = await connectMongo()
	setDb(db)
	setRedis(new MongoCoordinator())
	try {
		await t.test("overlapping usage batches from several workers count every request once", async () => {
			const createdAt = new Date("2026-12-31T23:59:59.900Z")
			const rows = Array.from({ length: 250 }, (_, i) =>
				buildUsageLog(usageInput({ requestId: `overlap-${i}`, userId: `u${i % 5}`, createdAt })))
			// Every worker carries a different, overlapping slice.
			await Promise.all([rows, rows.slice(100), rows.slice(0, 150), [...rows].reverse()].map((slice) => persist(slice)))
			assert.equal(await (await usageLogs("202612")).countDocuments({}), 250)
			const total = await (await usageRollups()).findOne({ _id: "global:all:2026-12-31T23" })
			assert.equal(total?.requests, 250)
			assert.equal(total?.quota, 2500)
		})
		await t.test("a batch across the new year lands in both months", async () => {
			await recordUsage(usageInput({ requestId: "eve", createdAt: new Date("2026-12-31T23:59:59.999Z") }))
			await recordUsage(usageInput({ requestId: "new-year", createdAt: new Date("2027-01-01T00:00:00.000Z") }))
			assert.equal(await flushUsageBuffer(), 2)
			assert.equal(await pendingUsageCount(), 0)
			assert.equal((await (await usageLogs("202612")).findOne({ _id: "eve" }))?.quota, 10)
			assert.equal((await (await usageLogs("202701")).findOne({ _id: "new-year" }))?.quota, 10)
			assert.equal((await (await usageRollups()).findOne({ _id: "global:all:2027-01-01T00" }))?.requests, 1)
		})
		await t.test("overlapping polls close and refund a failed job exactly once", async () => {
			const user = await createUser({ username: "job-owner", quota: 1000 })
			const { token } = await createToken({ userId: user._id, quota: 1000, unlimitedQuota: false })
			const { taskId } = await createTask({
				platform: "suno", action: "generate", userId: user._id, tokenId: token._id, channelId: "c", model: "suno", quota: 500,
			})
			const closed = await Promise.all(Array.from({ length: 8 }, () => failTask(taskId, { failReason: "render error" })))
			assert.equal(closed.filter(Boolean).length, 1)
			assert.equal(await refundFailedTask(taskId), 0)
			assert.equal(await updateOpenTask(taskId, { status: "in_progress" }), false)
			assert.equal((await (await tasks()).findOne({ taskId }))?.status, "failure")
			assert.equal((await (await users()).findOne({ _id: user._id }))?.quota, 1500)
			assert.equal((await (await tokens()).findOne({ _id: token._id }))?.quota, 1500)
		})
		await t.test("dropping a leftover price row keeps the live price", async () => {
			const rows = await modelPricing()
			await upsertPricing({ model: "gpt-4o", modelRatio: 99, completionRatio: 2 })
			await rows.insertOne({
				_id: "openai/gpt-4o", modelRatio: 1, completionRatio: 1, usageSemantic: "inclusive", source: "manual", updatedAt: new Date(),
			})
			await deletePricing("openai/gpt-4o")
			assert.deepEqual((await rows.find({})).map((row) => row._id), ["gpt-4o"])
		})
		await t.test("operator scripts run, and seeding twice is safe", async () => {
			const script = async (name: string, env: Record<string, string> = {}) => (await promisify(execFile)(
				process.execPath, ["--experimental-strip-types", "--no-warnings", `scripts/${name}.ts`],
				{ env: { ...process.env, ...env } },
			)).stdout
			assert.match(await script("ensure-indexes"), /Indexes ensured: \d+/)
			const seed = { SEED_USERNAME: "seeded", SEED_PROVIDER_KEY: "opaque-seed-fixture", CHANNEL_KEY_MASTER: "seed-master-fixture-0123456789abcdef" }
			assert.match(await script("seed", seed), /relay key \(shown once/)
			const before = await (await tokens()).countDocuments({})
			assert.match(await script("seed", seed), /relay key \(shown once/)
			assert.equal(await (await tokens()).countDocuments({}), before + 1)
			assert.equal(await (await channels()).countDocuments({}), 1)
			assert.equal(await (await channelKeys()).countDocuments({}), 1)
		})
	} finally {
		setDb(null)
		setRedis(null)
		await closeMongo()
		const cleanup = new MongoClient(uri!)
		try { await cleanup.db(databaseName).dropDatabase() } finally { await cleanup.close() }
	}
})
