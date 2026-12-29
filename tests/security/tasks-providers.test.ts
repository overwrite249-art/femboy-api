/** Async jobs, against the reply shapes the media platforms document. */
import test, { beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { createChannel, createToken, createUser } from "../../lib/admin/store.ts"
import { setDb, tasks } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import { redisCommand, setRedis } from "../../lib/redis/client.ts"
import { K } from "../../lib/redis/keys.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { extractUpstreamTaskId } from "../../lib/tasks/index.ts"
import { interpretPollResult } from "../../lib/tasks/poll.ts"
import { handleTaskSubmit } from "../../lib/tasks/submit.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import type { TaskPlatform } from "../../lib/db/types.ts"

const originalFetch = globalThis.fetch
beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	setDnsResolver(async () => ["8.8.8.8"])
	process.env.KEY_PEPPER = "task-pepper-fixture"
	process.env.CHANNEL_KEY_MASTER = "task-master-fixture-0123456789abcdef"
	process.env.MIN_AUTH_LATENCY_MS = "0"
})
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

async function submit(platform: TaskPlatform, reply: unknown, groups = ["default"], init: ResponseInit = {}) {
	const user = await createUser({ username: "member", quota: 1_000_000 })
	const { key } = await createToken({ userId: user._id, unlimitedQuota: true })
	await createChannel({
		name: platform, type: platform, baseUrl: "https://provider.example", keys: ["opaque-task-provider-fixture"],
		groups, config: { submitPaths: ["/run"] },
	})
	globalThis.fetch = async () => Response.json(reply, init)
	const response = await handleTaskSubmit(new Request(`https://gateway.test/${platform}/run`, {
		method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}",
	}), { platform, action: "run", path: "/run" })
	const [stored] = await (await tasks()).find({})
	return { response, text: await response.text(), stored, userId: user._id }
}

test("a media channel offered to every group serves every group", async () => {
	const { response } = await submit("video", { id: "job-1", status: "queued" }, ["*"])
	assert.equal(response.status, 200)
})

test("a dify run is tracked by the id its status endpoint takes", async () => {
	// GET /v1/workflows/run/:workflow_run_id; task_id is only good for stopping it.
	const { stored, text } = await submit("dify", {
		workflow_run_id: "run-abc", task_id: "stop-xyz", data: { id: "run-abc", status: "running" },
	})
	assert.equal(stored.upstreamTaskId, "run-abc")
	assert.ok(!text.includes("run-abc") && !text.includes("stop-xyz"), text)
})

test("a suno job whose id is the whole data field is tracked, not taken for a finished song", async () => {
	const { stored, text } = await submit("suno", { code: "success", message: "", data: "736a6f88-bd29-4b1e" })
	assert.equal(stored.upstreamTaskId, "736a6f88-bd29-4b1e")
	assert.equal(stored.status, "submitted")
	assert.ok(!text.includes("736a6f88-bd29-4b1e"), text)
	assert.equal(extractUpstreamTaskId({ data: "completed" }), "")
})

test("a failed kling job reports kling's reason, not the success of the poll itself", () => {
	const verdict = interpretPollResult({
		code: 0, message: "SUCCEED", request_id: "r", data: { task_id: "t", task_status: "failed", task_status_msg: "content rejected" },
	})
	assert.equal(verdict.status, "failure")
	assert.equal(verdict.failReason, "content rejected")
})

test("a job Midjourney refuses does not use up the success window", async () => {
	const slots = async (userId: string) => Number(await redisCommand(["ZCARD", K.successWindow(userId)]))
	const accepted = await submit("midjourney", { code: 1, result: "123456" })
	assert.equal(await slots(accepted.userId), 1)
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	const refused = await submit("midjourney", { code: 24, description: "banned prompt" })
	assert.equal(refused.stored.status, "failure")
	assert.equal(await slots(refused.userId), 0)
})

test("a media provider's Retry-After reaches the client", async () => {
	const { response } = await submit("video", { error: { message: "slow down" } }, ["default"], { status: 429, headers: { "retry-after": "17" } })
	assert.equal(response.status, 429)
	assert.equal(response.headers.get("retry-after"), "17")
})
