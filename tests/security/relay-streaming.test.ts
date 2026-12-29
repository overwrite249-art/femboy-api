import test from "node:test"
import assert from "node:assert/strict"

import { frames, gateway, json, provider, relayInput, sse, usageRow } from "./relay-fixture.ts"
import type { Frame } from "./relay-fixture.ts"
import { relay } from "../../lib/relay/pipeline.ts"

const claudeBody = { model: "m", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }
const geminiBody = { contents: [{ role: "user", parts: [{ text: "hi" }] }] }

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
	({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })
const usageChunk = { id: "c", choices: [], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 30 } } }
const fragment = (index: number, args: string, name?: string) =>
	chunk({ tool_calls: [{ index, ...(name ? { id: `call_${name}`, type: "function" } : {}), function: { ...(name ? { name } : {}), arguments: args } }] })

const twoToolCalls = [
	chunk({ role: "assistant", content: "let me look" }),
	fragment(0, "", "alpha"), fragment(0, '{"a":'), fragment(0, "1}"),
	fragment(1, "", "beta"), fragment(1, '{"b":2}'),
	chunk({}, "tool_calls"), usageChunk, "[DONE]",
]

const claudeEvents = [
	{ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "now", input: {} } },
	{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
	{ type: "message_stop" },
]

/** The error object a client of each dialect would find in the stream. */
function errorIn(seen: Frame[]): Record<string, unknown> | undefined {
	return seen.find((frame) => frame.data.error !== undefined)?.data.error as Record<string, unknown> | undefined
}

test("a translated stream asks the provider to stream and to report usage", async () => {
	await gateway([{ _id: "c0" }])
	for (const [clientDialect, body] of [["anthropic", claudeBody], ["gemini", geminiBody]] as const) {
		const { call, sent } = provider(() => sse([chunk({ content: "hi" }, "stop"), usageChunk, "[DONE]"]))
		const response = await relay(relayInput({ upstream: call, stream: true, clientDialect, body }))
		await response.text()
		assert.equal(sent[0].body.stream, true, clientDialect)
		assert.deepEqual(sent[0].body.stream_options, { include_usage: true }, clientDialect)
		assert.ok(Number((await usageRow())?.quota) > 0, `${clientDialect} stream was free`)
	}

	await gateway([{ _id: "c0", type: "anthropic" }])
	const { call, sent } = provider(() => sse(claudeEvents, true))
	await (await relay(relayInput({ upstream: call, stream: true, clientDialect: "gemini", body: geminiBody }))).text()
	assert.equal(sent[0].body.stream, true)
	assert.equal(sent[0].body.stream_options, undefined)
})

test("a gemini client receives streamed tool calls with their arguments", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse(twoToolCalls))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "gemini", body: geminiBody }))
	const parts = frames(await response.text()).flatMap((frame) =>
		((frame.data.candidates as Array<{ content: { parts: unknown[] } }> | undefined)?.[0].content.parts ?? []))
	assert.deepEqual(parts, [
		{ text: "let me look" },
		{ functionCall: { name: "alpha", args: { a: 1 } } },
		{ functionCall: { name: "beta", args: { b: 2 } } },
	])
})

test("parallel tool calls that all claim index 0 stay separate", async () => {
	const same = [
		chunk({ tool_calls: [{ id: "call_a", type: "function", function: { name: "alpha", arguments: '{"a":1}' } }] }),
		chunk({ tool_calls: [{ id: "call_b", type: "function", function: { name: "beta", arguments: '{"b":2}' } }] }),
		chunk({}, "tool_calls"), "[DONE]",
	]
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse(same))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "gemini", body: geminiBody }))
	const parts = frames(await response.text()).flatMap((frame) =>
		((frame.data.candidates as Array<{ content: { parts: unknown[] } }> | undefined)?.[0].content.parts ?? []))
	assert.deepEqual(parts, [{ functionCall: { name: "alpha", args: { a: 1 } } }, { functionCall: { name: "beta", args: { b: 2 } } }])
})

test("anthropic content blocks are closed before the next one opens", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse(twoToolCalls))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "anthropic", body: claudeBody }))
	const seen = frames(await response.text())
	const order = seen.filter((frame) => /content_block_st/.test(String(frame.event)))
		.map((frame) => `${String(frame.event).slice(14)} ${String(frame.data.index)}`)
	assert.deepEqual(order, ["start 0", "stop 0", "start 1", "stop 1", "start 2", "stop 2"])
	const args = (index: number) => seen.filter((frame) => frame.data.index === index && frame.event === "content_block_delta")
		.map((frame) => (frame.data.delta as Record<string, string>).partial_json).join("")
	assert.equal(args(1), '{"a":1}')
	assert.equal(args(2), '{"b":2}')
})

test("text after a tool call opens a block of its own", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse([chunk({ content: "a" }), fragment(0, "{}", "f"), chunk({ content: "b" }, "stop"), "[DONE]"]))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "anthropic", body: claudeBody }))
	const text = frames(await response.text()).filter((frame) => (frame.data.delta as Record<string, unknown> | undefined)?.type === "text_delta")
	assert.deepEqual(text.map((frame) => frame.data.index), [0, 2])
})

test("an anthropic client learns the input and cached token counts of a translated stream", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => sse([chunk({ content: "hi" }, "stop"), usageChunk, "[DONE]"]))
	const response = await relay(relayInput({ upstream: call, stream: true, clientDialect: "anthropic", body: claudeBody }))
	const delta = frames(await response.text()).find((frame) => frame.event === "message_delta")
	assert.deepEqual(delta?.data.usage, { input_tokens: 70, cache_read_input_tokens: 30, output_tokens: 40 })
})

test("an openai client that asked for usage gets the frame from any kind of channel", async () => {
	const body = { model: "m", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] }
	for (const [type, reply] of [
		["anthropic", () => sse(claudeEvents, true)],
		["gemini", () => sse([{ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }])],
	] as const) {
		await gateway([{ _id: "c0", type }])
		const { call } = provider(reply)
		const asked = frames(await (await relay(relayInput({ upstream: call, stream: true, body, usageInjected: false }))).text())
		assert.deepEqual(asked.at(-1)?.data, { done: true })
		const last = asked.at(-2)!.data
		assert.deepEqual(last.choices, [], type)
		assert.equal((last.usage as Record<string, unknown>).total_tokens, 15)
		// A client that did not ask must not see a frame it never requested.
		const silent = await (await relay(relayInput({ upstream: call, stream: true, body, usageInjected: true }))).text()
		assert.ok(!silent.includes('"usage"'))
	}
})

test("a tool call without arguments streams as an empty object, not an empty string", async () => {
	await gateway([{ _id: "c0", type: "anthropic" }])
	const { call } = provider(() => sse(claudeEvents, true))
	const response = await relay(relayInput({ upstream: call, stream: true }))
	const args = frames(await response.text()).flatMap((frame) => {
		const choice = (frame.data.choices as Array<{ delta: { tool_calls?: Array<{ function: { arguments: string } }> } }> | undefined)?.[0]
		return choice?.delta.tool_calls?.map((entry) => entry.function.arguments) ?? []
	}).join("")
	assert.deepEqual(JSON.parse(args), {})
})

test("a provider error in the middle of a stream reaches the client in its own dialect", async () => {
	const failures = {
		openai: () => sse([chunk({ content: "par" }), { error: { message: "boom", type: "server_error" } }]),
		anthropic: () => sse([
			claudeEvents[0], { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
			{ type: "error", error: { type: "overloaded_error", message: "boom" } },
		], true),
		gemini: () => sse([
			{ candidates: [{ content: { parts: [{ text: "par" }] } }] },
			{ error: { code: 503, message: "boom", status: "UNAVAILABLE" } },
		]),
	}
	const bodies = { openai: { ...claudeBody }, anthropic: claudeBody, gemini: geminiBody }
	for (const type of ["openai", "anthropic", "gemini"] as const) {
		for (const clientDialect of ["openai", "anthropic", "gemini"] as const) {
			await gateway([{ _id: "c0", type }])
			const { call } = provider(failures[type])
			const response = await relay(relayInput({ upstream: call, stream: true, clientDialect, body: bodies[clientDialect] }))
			const seen = frames(await response.text())
			const label = `${type} channel, ${clientDialect} client`
			assert.equal(errorIn(seen)?.message, "boom", label)
			assert.equal((await usageRow())?.status, "error", label)
			if (clientDialect === "anthropic") {
				const frame = seen.find((entry) => entry.event === "error")
				assert.equal(frame?.data.type, "error", label)
				if (type === "anthropic") assert.equal(errorIn(seen)?.type, "overloaded_error")
			}
			if (clientDialect === "gemini" && type === "gemini") assert.equal(errorIn(seen)?.code, 503)
		}
	}
})

test("a prompt gemini refuses ends a stream with content_filter, as it does a buffered reply", async () => {
	await gateway([{ _id: "c0", type: "gemini" }])
	const { call } = provider(() => sse([{ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 4 } }]))
	const response = await relay(relayInput({ upstream: call, stream: true }))
	const reasons = frames(await response.text()).flatMap((frame) =>
		(frame.data.choices as Array<{ finish_reason: string | null }> | undefined)?.map((choice) => choice.finish_reason) ?? [])
	assert.ok(reasons.includes("content_filter"), JSON.stringify(reasons))
})

test("streamed audio and image tokens are billed like buffered ones", async () => {
	const usage = {
		prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500,
		prompt_tokens_details: { cached_tokens: 0, audio_tokens: 800 },
		completion_tokens_details: { reasoning_tokens: 0, audio_tokens: 400 },
	}
	const quotas: unknown[] = []
	for (const stream of [false, true]) {
		await gateway([{ _id: "c0" }])
		const { call } = provider(() => stream
			? sse([chunk({ content: "x" }, "stop"), { id: "c", choices: [], usage }, "[DONE]"])
			: json({ choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }], usage }))
		const response = await relay(relayInput({ upstream: call, stream, model: "gpt-4o-audio-preview" }))
		await response.text()
		quotas.push((await usageRow())?.quota)
	}
	assert.equal(quotas[1], quotas[0])
})

test("streamed one-hour cache writes are billed like buffered ones", async () => {
	const usage = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 }, output_tokens: 5, output_tokens_details: { thinking_tokens: 1 } }
	for (const clientDialect of ["openai", "anthropic"] as const) {
		const quotas: unknown[] = []
		for (const stream of [false, true]) {
			await gateway([{ _id: "c0", type: "anthropic" }])
			const { call } = provider(() => stream
				? sse([{ type: "message_start", message: { usage: { ...usage, output_tokens: 1 } } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }, { type: "message_stop" }], true)
				: json({ content: [], stop_reason: "end_turn", usage }))
			const response = await relay(relayInput({ upstream: call, stream, clientDialect, model: "claude-sonnet-4", body: { ...claudeBody, stream } }))
			await response.text()
			quotas.push((await usageRow())?.quota)
		}
		assert.equal(quotas[1], quotas[0], clientDialect)
	}
})

test("anthropic cache tokens are billed when the reply itemises its thinking tokens", async () => {
	const usage = { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000, output_tokens: 5 }
	const quotas: unknown[] = []
	for (const extra of [{}, { output_tokens_details: { thinking_tokens: 2 } }]) {
		await gateway([{ _id: "c0", type: "anthropic" }])
		const { call } = provider(() => json({ content: [], stop_reason: "end_turn", usage: { ...usage, ...extra } }))
		await relay(relayInput({ upstream: call, model: "claude-sonnet-4" }))
		assert.equal((await usageRow())?.promptTokens, 6010)
		quotas.push((await usageRow())?.quota)
	}
	assert.equal(quotas[1], quotas[0])
})

test("a provider that fills in both spellings of the token counts is not free", async () => {
	// Gateways used as providers send OpenAI's chat counts next to empty Responses API ones.
	const usage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, input_tokens: 0, output_tokens: 0, input_tokens_details: null }
	for (const stream of [false, true]) {
		await gateway([{ _id: "c0" }])
		const { call } = provider(() => stream
			? sse([chunk({ content: "x" }, "stop"), { id: "c", choices: [], usage }, "[DONE]"])
			: json({ choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }], usage }))
		await (await relay(relayInput({ upstream: call, stream }))).text()
		assert.equal((await usageRow())?.promptTokens, 1000, stream ? "streamed" : "buffered")
	}
})
