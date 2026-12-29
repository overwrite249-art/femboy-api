// Tools a provider runs itself are priced per call, on top of the tokens.
import test from "node:test"
import assert from "node:assert/strict"

import { gateway, json, provider, relayInput, sse, usageRow } from "./relay-fixture.ts"
import type { ChannelSpec } from "./relay-fixture.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import type { RelayInput } from "../../lib/relay/pipeline.ts"

async function toolCallsFor(channel: ChannelSpec, input: Partial<RelayInput>, reply: () => Response): Promise<{ toolCalls: unknown; quota: number }> {
	await gateway([channel])
	const response = await relay(relayInput({ upstream: provider(reply).call, ...input }))
	await response.text()
	const row = await usageRow()
	return { toolCalls: row?.toolCalls, quota: Number(row?.quota) }
}

test("/v1/alpha/search is billed as a web search", async () => {
	const search = { endpoint: "search", body: { model: "m", query: "x" } } as const
	const { toolCalls, quota } = await toolCallsFor({ _id: "c0" }, search, () => json({ results: [] }))
	assert.deepEqual(toolCalls, { web_search: 1 })
	// $10 per thousand calls, at 500,000 units to the dollar.
	assert.equal(quota, 5_000)
})

test("web searches in a Responses API reply are billed, buffered and streamed", async () => {
	const output = [
		{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", queries: ["a"] } },
		{ type: "web_search_call", id: "ws_2", status: "completed", action: { type: "open_page", url: "https://example.com" } },
		{ type: "web_search_call", id: "ws_3", status: "completed", action: { type: "search", queries: ["b"] } },
		{ type: "web_search_call", id: "ws_4", status: "failed", action: { type: "search", queries: ["c"] } },
		{ type: "file_search_call", id: "fs_1", status: "completed" },
		{ type: "message", id: "msg_1", content: [] },
	]
	const usage = { input_tokens: 0, output_tokens: 0 }
	const input = { endpoint: "responses", body: { model: "m", input: "x" } } as const
	const expected = { web_search: 2, file_search: 1 }
	const buffered = await toolCallsFor({ _id: "c0" }, input, () => json({ id: "r", model: "m", output, usage }))
	assert.deepEqual(buffered.toolCalls, expected)
	assert.equal(buffered.quota, 2 * 5_000 + 1_250)

	const streamed = await toolCallsFor({ _id: "c0" }, { ...input, stream: true }, () => sse([
		...output.map((item) => ({ type: "response.output_item.done", item })),
		{ type: "response.completed", response: { id: "r", model: "m", output, usage } },
	], true))
	assert.deepEqual(streamed, buffered)
})

test("anthropic web searches are billed, buffered and streamed", async () => {
	const usage = { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }
	const channel = { _id: "c0", type: "anthropic" } as const
	const body = { model: "m", max_tokens: 5, tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [] }
	for (const clientDialect of ["anthropic", "openai"] as const) {
		const buffered = await toolCallsFor(channel, { clientDialect, body }, () => json({ content: [], stop_reason: "end_turn", usage }))
		assert.deepEqual(buffered, { toolCalls: { web_search: 3 }, quota: 15_000 }, clientDialect)
		const streamed = await toolCallsFor(channel, { clientDialect, body, stream: true }, () => sse([
			{ type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
			{ type: "message_stop" },
		], true))
		assert.deepEqual(streamed, buffered, clientDialect)
	}
})

test("google searches behind a grounded gemini reply are billed once per query", async () => {
	const frame = (webSearchQueries: string[]) => ({
		candidates: [{ content: { parts: [{ text: "x" }] }, groundingMetadata: { webSearchQueries } }],
		usageMetadata: { promptTokenCount: 0 },
	})
	const channel = { _id: "c0", type: "gemini" } as const
	const input = { clientDialect: "gemini", body: { contents: [], tools: [{ googleSearch: {} }] } } as const
	const buffered = await toolCallsFor(channel, input, () => json(frame(["a", "b", ""])))
	assert.deepEqual(buffered, { toolCalls: { google_search: 2 }, quota: 14_000 })
	// Each frame may repeat what the earlier ones reported.
	const streamed = await toolCallsFor(channel, { ...input, stream: true }, () => sse([frame(["a"]), frame(["a", "b"])]))
	assert.deepEqual(streamed, buffered)
})
