import test from "node:test"
import assert from "node:assert/strict"

import { users } from "../../lib/db/index.ts"
import { auth, gateway, json, provider, relayInput } from "./relay-fixture.ts"
import { relay } from "../../lib/relay/pipeline.ts"

const photo = "A".repeat(1_400_000) // about 1 MB of image, as base64

test("one photo does not reserve a million tokens' worth of balance", async () => {
	const bodies = {
		openai: { model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${photo}` } }] }] },
		anthropic: { model: "m", max_tokens: 10, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: photo } }] }] },
		gemini: { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: photo } }] }] },
	}
	for (const clientDialect of ["openai", "anthropic", "gemini"] as const) {
		await gateway([{ _id: "c0" }])
		// About ten cents. The photo costs well under one.
		await (await users()).updateOne({ _id: "u1" }, { $set: { quota: 50_000 } })
		const { call } = provider(() => json({ choices: [{ index: 0, message: { role: "assistant", content: "a cat" }, finish_reason: "stop" }], usage: { prompt_tokens: 800, completion_tokens: 5 } }))
		const response = await relay(relayInput({ upstream: call, clientDialect, body: bodies[clientDialect], auth: auth(`img-${clientDialect}`, { userQuota: 50_000 }) }))
		assert.equal(response.status, 200, clientDialect)
	}
})

test("a long text prompt is still reserved in full", async () => {
	await gateway([{ _id: "c0" }])
	await (await users()).updateOne({ _id: "u1" }, { $set: { quota: 50_000 } })
	const { call, sent } = provider(() => json({ choices: [] }))
	const body = { model: "m", messages: [{ role: "user", content: photo }] }
	await assert.rejects(relay(relayInput({ upstream: call, body, auth: auth("txt", { userQuota: 50_000 }) })), { code: "insufficient_quota" })
	assert.equal(sent.length, 0)
})
