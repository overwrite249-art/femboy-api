// A client and a channel that speak the same dialect must be connected to each
// other, not through a lossy trip into OpenAI's shape and back.
import test from "node:test"
import assert from "node:assert/strict"

import { frames, gateway, json, provider, relayInput, sse, usageRow } from "./relay-fixture.ts"
import { relay } from "../../lib/relay/pipeline.ts"

const claude = { _id: "c0", type: "anthropic" as const, modelMapping: { m: "claude-internal" } }
const gemini = { _id: "c0", type: "gemini" as const, modelMapping: { m: "gemini-internal" } }

const claudeRequest = {
	model: "m",
	max_tokens: 2048,
	system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral", ttl: "1h" } }],
	thinking: { type: "enabled", budget_tokens: 1024 },
	top_k: 5,
	metadata: { user_id: "u" },
	tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
	messages: [
		{ role: "user", content: [
			{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA" } },
			{ type: "text", text: "read this", cache_control: { type: "ephemeral" } },
		] },
		{ role: "assistant", content: [
			{ type: "thinking", thinking: "hmm", signature: "sig-1" },
			{ type: "tool_use", id: "toolu_1", name: "f", input: { a: 1 } },
		] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "boom" }] },
	],
}

test("an anthropic request reaches an anthropic channel with nothing dropped", async () => {
	await gateway([claude])
	const { call, sent } = provider(() => json({
		id: "msg_1", type: "message", role: "assistant", model: "claude-internal",
		content: [{ type: "thinking", thinking: "t", signature: "sig-2" }, { type: "text", text: "ok", citations: [] }],
		stop_reason: "stop_sequence", stop_sequence: "END",
		usage: { input_tokens: 10, cache_creation_input_tokens: 7, cache_read_input_tokens: 5, output_tokens: 3 },
	}))
	const response = await relay(relayInput({ upstream: call, clientDialect: "anthropic", body: claudeRequest }))
	assert.deepEqual(sent[0].body, { ...claudeRequest, model: "claude-internal" })

	const body = await response.json() as Record<string, unknown>
	assert.equal(body.model, "m", "the mapped name must not leak")
	assert.deepEqual((body.content as Array<Record<string, unknown>>)[0], { type: "thinking", thinking: "t", signature: "sig-2" })
	assert.equal(body.stop_reason, "stop_sequence")
	assert.equal(body.stop_sequence, "END")
	assert.equal((body.usage as Record<string, unknown>).cache_creation_input_tokens, 7)
	assert.equal((await usageRow())?.promptTokens, 22)
})

test("an anthropic stream over an anthropic channel keeps thinking, signatures and block order", async () => {
	await gateway([claude])
	const events = [
		{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-internal", content: [], usage: { input_tokens: 9, cache_read_input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "ping" },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } },
		{ type: "message_stop" },
	]
	const { call } = provider(() => sse(events, true))
	const response = await relay(relayInput({ upstream: call, clientDialect: "anthropic", stream: true, body: { ...claudeRequest, stream: true } }))
	const seen = frames(await response.text())
	const expected = structuredClone(events) as Array<Record<string, unknown>>
	;(expected[0].message as Record<string, unknown>).model = "m"
	assert.deepEqual(seen.map((frame) => frame.data), expected)
	assert.deepEqual(seen.map((frame) => frame.event), events.map((event) => event.type))
	const row = await usageRow()
	assert.equal(row?.promptTokens, 10)
	assert.equal(row?.completionTokens, 12)
	assert.equal(row?.status, "success")
})

test("count_tokens returns the provider's count", async () => {
	await gateway([claude])
	const { call, sent } = provider(() => json({ input_tokens: 1234 }))
	const body = { model: "m", messages: [{ role: "user", content: "hi" }] }
	const response = await relay(relayInput({ upstream: call, clientDialect: "anthropic", endpoint: "countTokens", body }))
	assert.match(sent[0].url, /\/v1\/messages\/count_tokens$/)
	// The endpoint has no max_tokens parameter; inventing one is refused upstream.
	assert.deepEqual(sent[0].body, { ...body, model: "claude-internal" })
	assert.deepEqual(await response.json(), { input_tokens: 1234 })
})

test("a gemini request reaches a gemini channel with nothing dropped", async () => {
	await gateway([gemini])
	const request = {
		system_instruction: { parts: [{ text: "Be brief." }] },
		contents: [
			{ role: "user", parts: [{ text: "hi" }, { inlineData: { mimeType: "audio/wav", data: "AAAA" } }] },
			{ role: "model", parts: [{ functionCall: { name: "f", args: {} }, thoughtSignature: "sig" }] },
			{ role: "user", parts: [{ functionResponse: { name: "f", response: { ok: true } } }] },
		],
		tools: [{ googleSearch: {} }],
		safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_LOW_AND_ABOVE" }],
		generationConfig: { topK: 3, thinkingConfig: { thinkingBudget: 0 }, responseMimeType: "application/json" },
	}
	const { call, sent } = provider(() => json({
		candidates: [{ content: { role: "model", parts: [{ text: "ok", thoughtSignature: "sig-2" }] }, finishReason: "STOP", groundingMetadata: { a: 1 } }],
		modelVersion: "gemini-internal",
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
	}))
	const response = await relay(relayInput({ upstream: call, clientDialect: "gemini", body: request }))
	assert.deepEqual(sent[0].body, request)
	const body = await response.json() as Record<string, unknown>
	const candidate = (body.candidates as Array<Record<string, unknown>>)[0]
	assert.deepEqual(candidate.groundingMetadata, { a: 1 })
	assert.deepEqual((candidate.content as Record<string, unknown>).parts, [{ text: "ok", thoughtSignature: "sig-2" }])
	assert.equal(body.modelVersion, "m")
	assert.equal((await usageRow())?.completionTokens, 2)
})

test("a gemini stream over a gemini channel is forwarded frame for frame", async () => {
	await gateway([gemini])
	const events = [
		{ candidates: [{ content: { role: "model", parts: [{ text: "a", thought: true }] }, index: 0 }], modelVersion: "gemini-internal", usageMetadata: { promptTokenCount: 4 } },
		{ candidates: [{ content: { role: "model", parts: [{ text: "", thoughtSignature: "sig" }] }, finishReason: "STOP", index: 0 }], modelVersion: "gemini-internal", usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 3 } },
	]
	const { call } = provider(() => sse(events))
	const response = await relay(relayInput({ upstream: call, clientDialect: "gemini", stream: true, body: { contents: [] } }))
	const seen = frames(await response.text())
	assert.deepEqual(seen.map((frame) => frame.data), events.map((event) => ({ ...event, modelVersion: "m" })))
	assert.equal((await usageRow())?.completionTokens, 5)
})

test("gemini countTokens and embeddings keep their own bodies, paths and replies", async () => {
	await gateway([gemini])
	const replies = [
		{ totalTokens: 31 },
		{ totalTokens: 32 },
		{ embedding: { values: [0.1, 0.2] } },
		{ embeddings: [{ values: [0.1] }, { values: [0.2] }] },
	]
	const { call, sent } = provider((_sent, index) => json(replies[index]))
	const content = { parts: [{ text: "hi" }] }
	const bodies = [
		{ contents: [{ role: "user", ...content }] },
		{ generateContentRequest: { model: "models/m", contents: [{ role: "user", ...content }], systemInstruction: content } },
		{ model: "models/m", content, outputDimensionality: 2 },
		{ requests: [{ model: "models/m", content }, { model: "models/m", content }] },
	]
	const endpoints = ["countTokens", "countTokens", "embeddings", "embeddings.batch"] as const
	const seen = []
	for (const [index, endpoint] of endpoints.entries()) {
		const response = await relay(relayInput({ upstream: call, clientDialect: "gemini", endpoint, body: bodies[index] }))
		seen.push(await response.json())
	}
	assert.deepEqual(seen, replies)
	assert.deepEqual(sent.map((entry) => entry.url.split("/").at(-1)), [
		"gemini-internal:countTokens", "gemini-internal:countTokens",
		"gemini-internal:embedContent", "gemini-internal:batchEmbedContents",
	])
	// A nested model name has to agree with the one in the path.
	assert.deepEqual(sent[0].body, bodies[0])
	assert.equal((sent[1].body.generateContentRequest as Record<string, unknown>).model, "models/gemini-internal")
	assert.deepEqual(sent[2].body, { ...bodies[2], model: "models/gemini-internal" })
	assert.deepEqual((sent[3].body.requests as Array<Record<string, unknown>>).map((entry) => entry.model),
		["models/gemini-internal", "models/gemini-internal"])
})

test("GEMINI_SAFETY_OFF still overrides a gemini client's own settings", async () => {
	await gateway([gemini])
	process.env.GEMINI_SAFETY_OFF = "true"
	try {
		const { call, sent } = provider(() => json({ candidates: [] }))
		await relay(relayInput({ upstream: call, clientDialect: "gemini", body: { contents: [], safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_LOW_AND_ABOVE" }] } }))
		const settings = sent[0].body.safetySettings as Array<Record<string, unknown>>
		assert.ok(settings.length > 1 && settings.every((entry) => entry.threshold === "BLOCK_NONE"))
	} finally {
		delete process.env.GEMINI_SAFETY_OFF
	}
})
