process.env.CRON_SECRET = "health-test-cron-value-000000000000"

import test from "node:test"
import assert from "node:assert/strict"

import { attentionList } from "../../lib/admin/catalog.ts"
import { schedulerHealth, systemHealth } from "../../lib/admin/health.ts"
import { runCronJob } from "../../lib/cron/guard.ts"
import { setDb } from "../../lib/db/index.ts"
import { INDEXES, ensureIndexes } from "../../lib/db/indexes.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"

function fresh() {
	const db = new MemoryDatabase()
	setDb(db)
	setRedis(new MemoryRedis())
	return db
}
const call = (secret = process.env.CRON_SECRET) =>
	new Request("https://gateway.test/api/cron/x", { headers: { authorization: "Bearer " + secret } })
const ids = async (now?: Date) => (await attentionList(now)).map((item) => item.id)

test("the console learns when the scheduler last ran and when it stops", async () => {
	fresh()
	assert.equal((await schedulerHealth()).lastRunAt, null)
	assert.ok(!(await ids()).includes("scheduler"), "a fresh deployment is not an outage")
	await runCronJob(call(), "flush", async () => ({ rows: 1 }))
	const health = await systemHealth()
	assert.equal(health.database.ok, true)
	assert.deepEqual(health.scheduler.jobs.map((job) => [job.name, job.ok]), [["flush", true]])
	assert.ok(!(await ids()).includes("scheduler"))
	assert.ok((await ids(new Date(Date.now() + 2 * 3_600_000))).includes("scheduler"))
})

test("a failing job is reported, and a refused caller leaves no trace", async () => {
	fresh()
	assert.equal((await runCronJob(call("wrong"), "flush", async () => ({}))).status, 403)
	assert.equal((await schedulerHealth()).lastRunAt, null)
	await runCronJob(call(), "flush", async () => { throw new Error("boom") })
	assert.deepEqual((await schedulerHealth()).failing, ["flush"])
	assert.ok((await ids()).includes("scheduler"))
})

test("a broken heartbeat store does not fail the job", async () => {
	fresh()
	const broken = new MemoryRedis()
	broken.command = async () => { throw new Error("down") }
	setRedis(broken)
	assert.equal((await runCronJob(call(), "flush", async () => ({ rows: 1 }))).status, 200)
})

test("every index is still applied when collections go side by side, and a failure still surfaces", async () => {
	const seen: string[] = []
	let active = 0
	let most = 0
	const db = {
		collection: (name: string) => ({
			async createIndexes() {
				most = Math.max(most, ++active)
				await new Promise((resolve) => setTimeout(resolve, 1))
				active -= 1
				seen.push(name)
			},
		}),
	}
	await ensureIndexes(db as never, ["202601"])
	const expected = Object.entries(INDEXES).filter(([, specs]) => specs.length).length + 1
	assert.equal(new Set(seen).size, expected)
	assert.ok(most > 1 && most <= 6)
	const failing = { collection: () => ({ createIndexes: async () => { throw new Error("denied") } }) }
	await assert.rejects(ensureIndexes(failing as never), /denied/)
})
