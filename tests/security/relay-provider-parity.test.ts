/**
 * Replies and requests that real providers send and that used to be lost,
 * misreported or served for free on their way through the gateway.
 */
import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { auth, frames, gateway, json, ORIGIN, provider, relayInput, sse, usageRow } from "./relay-fixture.ts"
import { users } from "../../lib/db/index.ts"
import { insufficientQuota, upstreamTimeout } from "../../lib/http/errors.ts"
import { errorBody } from "../../lib/http/respond.ts"
import { relayPassthrough } from "../../lib/relay/passthrough.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import {
	anthropicToOpenaiRequest,
	createAnthropicStreamTranslator,
	createOpenaiStreamTranslator,
	geminiToOpenaiRequest,
	openaiToAnthropicRequest,
	openaiToAnthropicResponse,
	openaiToGeminiResponse,
} from "../../lib/transform/index.ts"
import type { SseEvent } from "../../lib/transform/index.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import { POST as gemini } from "../../app/api/v1beta/models/[...path]/route.ts"

const originalFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

const claudeBody = { model: "m", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }
const event = (payload: unknown): SseEvent => ({ event: null, data: JSON.stringify(payload), id: null, retry: null, comment: null })
const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
	({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })
const balance = async (): Promise<number> => (await (await users()).findOne({ _id: "u1" }))!.quota

// --- translation -------------------------------------------------------------

test("a tool the client forced still ends an anthropic turn with tool_use", async () => {
	// OpenAI reports "stop", not "tool_calls", when tool_choice named the function.
	const call = { id: "call_1", type: "function", function: { name: "look", arguments: "{}" } }
	const buffered = openaiToAnthropicResponse({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "stop" }] })
	assert.equal(buffered.stop_reason, "tool_use")

	await gateway([{ _id: "c0" }])
	const { call: upstream } = provider(() => sse([chunk({ tool_calls: [{ index: 0, ...call }] }), chunk({}, "stop"), "[DONE]"]))
	const response = await relay(relayInput({ upstream, stream: true, clientDialect: "anthropic", body: claudeBody }))
	const end = frames(await response.text()).find((frame) => frame.event === "message_delta")
	assert.equal((end?.data.delta as Record<string, unknown>).stop_reason, "tool_use")

	// A call that was cut off is still a truncated reply.
	const cut = openaiToAnthropicResponse({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "length" }] })
	assert.equal(cut.stop_reason, "max_tokens")
})

test("an openai refusal reaches clients of the other dialects instead of an empty reply", async () => {
	const refused = { choices: [{ message: { role: "assistant", content: null, refusal: "I cannot help with that." }, finish_reason: "stop" }] }
	const claude = openaiToAnthropicResponse(refused)
	assert.deepEqual(claude.content, [{ type: "text", text: "I cannot help with that." }])
	assert.equal(claude.stop_reason, "refusal")
	const [candidate] = openaiToGeminiResponse(refused).candidates as Array<{ content: { parts: unknown[] }; finishReason: string }>
	assert.deepEqual(candidate.content.parts, [{ text: "I cannot help with that." }])
	assert.equal(candidate.finishReason, "SAFETY")

	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse([chunk({ role: "assistant", content: "", refusal: "" }), chunk({ refusal: "I cannot" }), chunk({ refusal: " help." }), chunk({}, "stop"), "[DONE]"]))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "anthropic", body: claudeBody }))
	const seen = frames(await response.text())
	assert.equal(seen.map((frame) => (frame.data.delta as { text?: string } | undefined)?.text ?? "").join(""), "I cannot help.")
	assert.equal((seen.find((frame) => frame.event === "message_delta")?.data.delta as Record<string, unknown>).stop_reason, "refusal")
})

test("an anthropic structured output request keeps its schema on an openai channel", () => {
	const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }
	const native = { ...claudeBody, output_config: { format: { type: "json_schema", schema } } }
	const translated = anthropicToOpenaiRequest(native)
	assert.deepEqual(translated.response_format, { type: "json_schema", json_schema: { name: "response", strict: true, schema } })
	assert.deepEqual(openaiToAnthropicRequest(translated).output_config, native.output_config)
	assert.equal(anthropicToOpenaiRequest(claudeBody).response_format, undefined)
})

test("gemini tool calls and results written in snake_case are not dropped", () => {
	const out = geminiToOpenaiRequest({
		contents: [
			{ role: "user", parts: [{ text: "weather?" }] },
			{ role: "model", parts: [{ function_call: { name: "look", args: { city: "Kyiv" } }, thought_signature: "sig" }] },
			{ role: "user", parts: [{ function_response: { name: "look", response: { sky: "clear" } } }] },
		],
	}, "m")
	const messages = out.messages as Array<Record<string, unknown>>
	assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "tool"])
	const [call] = messages[1].tool_calls as Array<Record<string, unknown>>
	assert.deepEqual(call.function, { name: "look", arguments: '{"city":"Kyiv"}' })
	assert.deepEqual(call.extra_content, { google: { thought_signature: "sig" } })
	assert.equal(messages[2].tool_call_id, call.id)
	assert.equal(messages[2].content, '{"sky":"clear"}')
})

test("null token counts at the end of an anthropic stream do not erase the real ones", () => {
	const translator = createAnthropicStreamTranslator({ model: "m" })
	translator.handle(event({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } }))
	translator.handle(event({
		type: "message_delta", delta: { stop_reason: "end_turn" },
		usage: { output_tokens: 7, input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null },
	}))
	assert.equal(translator.usage().prompt_tokens, 17)
	assert.equal(translator.usage().total_tokens, 24)
})

test("only the usage frame the gateway asked for is hidden from the client", () => {
	const translator = createOpenaiStreamTranslator({ model: "m", suppressUsageFrame: true })
	// Azure opens a stream with its verdict on the prompt, which has no choices.
	const filter = { choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }], usage: null }
	const [opening] = translator.handle(event(filter))
	assert.deepEqual(opening?.prompt_filter_results, filter.prompt_filter_results)
	// And "usage": null on every chunk is a side effect of the same option.
	const [content] = translator.handle(event({ ...chunk({ content: "hi" }), usage: null }))
	assert.ok(!("usage" in content))
	assert.deepEqual(translator.handle(event({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } })), [])

	const asked = createOpenaiStreamTranslator({ model: "m" })
	assert.equal(asked.handle(event({ ...chunk({ content: "hi" }), usage: null }))[0].usage, null)
})

test("anthropic clients get anthropic's names for billing and timeout errors", () => {
	const type = (error: Parameters<typeof errorBody>[0]) => (errorBody(error, "anthropic") as { error: { type: string } }).error.type
	assert.equal(type(insufficientQuota()), "billing_error")
	assert.equal(type(upstreamTimeout()), "timeout_error")
})

// --- the relay ---------------------------------------------------------------

test("a provider that ignores stream: true has its reply delivered and billed", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => json({
		choices: [{ index: 0, message: { role: "assistant", content: "whole answer" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 100, completion_tokens: 50 },
	}))
	const response = await relay(relayInput({ upstream: call, stream: true }))
	assert.match(response.headers.get("content-type") ?? "", /^application\/json/)
	assert.match(await response.text(), /whole answer/)
	assert.equal((await usageRow())?.completionTokens, 50)
})

test("an error sent with HTTP 200 is an error, buffered or in reply to a stream", async () => {
	for (const stream of [false, true]) {
		await gateway([{ _id: "c0" }])
		const before = await balance()
		// OpenRouter does this when the model fails after the request was accepted.
		const { call } = provider(() => json({ error: { code: 429, message: "model is overloaded" } }))
		await assert.rejects(relay(relayInput({ upstream: call, stream, clientDialect: "anthropic", body: claudeBody })), { status: 429, message: "model is overloaded" })
		assert.equal((await usageRow())?.status, "error")
		assert.equal(await balance(), before)
	}
	// A Responses object that failed is a reply of its own and names its usage.
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => json({ id: "r", object: "response", status: "failed", error: { code: "server_error", message: "x" }, output: [], usage: { input_tokens: 9, output_tokens: 0 } }))
	const response = await relay(relayInput({ upstream: call, endpoint: "responses", body: { model: "m", input: "hi" } }))
	assert.equal((await response.json() as { status: string }).status, "failed")
})

test("a finished reply without token counts is not free", async () => {
	const answer = "word ".repeat(400)
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse([chunk({ content: answer }), chunk({}, "stop"), "[DONE]"]))
	await (await relay(relayInput({ upstream: call, stream: true }))).text()
	const streamed = await usageRow()
	assert.equal(streamed?.status, "success")
	assert.equal(streamed?.completionTokens, 500)
	assert.ok(Number(streamed?.promptTokens) > 0)

	const { call: whole } = provider(() => json({ choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }] }))
	await relay(relayInput({ upstream: whole }))
	assert.equal((await usageRow())?.completionTokens, 500)
})

test("a streamed image larger than a text line may be is delivered and billed", async () => {
	await gateway([{ _id: "c0" }])
	const picture = "A".repeat(2_500_000)
	const { call } = provider(() => sse([{ type: "image_generation.completed", b64_json: picture, usage: { input_tokens: 50, output_tokens: 4000, input_tokens_details: { image_tokens: 0 } } }], true))
	const response = await relay(relayInput({ upstream: call, stream: true, endpoint: "images.generations", body: { model: "m", prompt: "a cat", stream: true } }))
	assert.ok((await response.text()).includes(picture))
	assert.equal((await usageRow())?.completionTokens, 4000)
})

test("a streamed image edit is billed for the tokens the provider reports", async () => {
	await gateway([{ _id: "c0" }])
	const usage = { input_tokens: 300, output_tokens: 6000, input_tokens_details: { image_tokens: 0 } }
	const { call } = provider(() => sse([
		{ type: "image_edit.partial_image", b64_json: "AAAA" },
		{ type: "image_edit.completed", b64_json: "B".repeat(2_000_000), usage },
	], true))
	const upstreamText = await (await call("https://c0.example.com", {}, {})).text()
	const response = await relayPassthrough({
		req: new Request(`${ORIGIN}/v1/images/edits`, { method: "POST" }), auth: auth("req-edit"), endpoint: "images.edits",
		model: "m", bodyBytes: new TextEncoder().encode('{"model":"m","stream":true}'), contentType: "application/json",
		upstream: call, recordBuffered: false,
	})
	assert.equal(await response.text(), upstreamText)
	const row = await usageRow("req-edit")
	assert.equal(row?.promptTokens, 300)
	assert.equal(row?.completionTokens, 6000)
})

test("streamGenerateContent answers with a JSON array unless events were asked for", async () => {
	const key = await gateway([{ _id: "c0", type: "gemini" }])
	setDnsResolver(async () => ["93.184.216.34"])
	const replies = ["one \u{1F431}", "two\n\nlines"].map((text) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }))
	globalThis.fetch = async () => sse(replies)
	const ask = (query: string) => gemini(new Request(`${ORIGIN}/v1beta/models/m:streamGenerateContent${query}`, {
		method: "POST", headers: { "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
	}), { params: Promise.resolve({ path: ["m:streamGenerateContent"] }) })

	const events = await ask("?alt=sse")
	assert.match(events.headers.get("content-type") ?? "", /^text\/event-stream/)
	assert.deepEqual(frames(await events.text()).map((frame) => frame.data), replies)

	for (const query of ["", "?alt=json"]) {
		const array = await ask(query)
		assert.match(array.headers.get("content-type") ?? "", /^application\/json/)
		assert.deepEqual(await array.json(), replies)
	}
})
