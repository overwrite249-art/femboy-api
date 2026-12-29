import { gateway, json, provider, relayInput, usageRow } from "./relay-fixture.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { setDb } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { ChannelDoc } from "../../lib/db/types.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import { resolveModel } from "../../lib/routing/mapping.ts"

test("a model named like something every object has is not mapped to it", async () => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	const channel = { _id: "c1", modelMapping: { "gpt-4o": "gpt-4o-mini" } } as unknown as ChannelDoc
	for (const name of ["constructor", "toString", "valueOf"]) assert.equal((await resolveModel(name, channel)).mapped, name)
	assert.equal((await resolveModel("gpt-4o", channel)).mapped, "gpt-4o-mini")
})

test("a model name nobody could have configured is refused before it reaches the usage log", async () => {
	await gateway([{ _id: "c1", models: [] }])
	const { call, sent } = provider(() => json({ choices: [{ message: { content: "hi" } }] }))
	await assert.rejects(
		relay(relayInput({ upstream: call, model: "m".repeat(300), body: { model: "m".repeat(300), messages: [{ role: "user", content: "hi" }] } })),
		(error: { status?: number }) => error.status === 400,
	)
	assert.equal(sent.length, 0)
	assert.equal(await usageRow(), null)
})
