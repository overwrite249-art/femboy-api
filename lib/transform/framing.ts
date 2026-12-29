/**
 * Writing a translated stream back out in the client's dialect.
 *
 * The translators in this directory all produce OpenAI-shaped chunks. That is
 * the right intermediate form, but it is not what an Anthropic or Gemini
 * client will parse, so the last step before the socket is to re-frame.
 *
 * The three dialects are shaped very differently:
 *
 * - OpenAI is a flat sequence of deltas ending in a [DONE] sentinel.
 * - Gemini is a sequence of whole response objects and has no sentinel.
 * - Anthropic is a tree. Content blocks are opened, appended to and closed,
 *   and the message itself is opened and closed around them. A client that
 *   never receives message_stop will wait until it times out, so the closing
 *   frames have to be emitted even when the upstream ends abruptly.
 *
 * Everything is serialised with formatSse, which splits payload newlines
 * across data: lines. Without that, a model asked to emit a blank line could
 * close the current frame and start one the gateway never wrote (GW-011).
 */

import { asArray, asNumber, asRecord, asString } from "../util/json.ts"
import { randomHex } from "../util/crypto.ts"
import { formatSse, sseDone } from "./sse.ts"
import { stopReasonFromOpenai } from "./anthropic.ts"
import { finishReasonToGemini } from "./gemini.ts"
import type { Dialect } from "./index.ts"

export type ClientFramer = {
	/** Frames to send before any content. */
	start: () => string
	/** Frames for one translated chunk. */
	chunk: (chunk: Record<string, unknown>) => string
	/** Closing frames, including usage where the dialect carries it. */
	finish: (usage?: Record<string, unknown>) => string
}

type Delta = {
	content: string
	refusal: string
	reasoning: string
	toolCalls: Array<Record<string, unknown>>
	finishReason: string
}

function readDelta(chunk: Record<string, unknown>): Delta {
	const choice = asRecord(asArray(chunk.choices)[0])
	const delta = asRecord(choice.delta)
	return {
		content: asString(delta.content),
		refusal: asString(delta.refusal),
		reasoning: asString(delta.reasoning_content),
		toolCalls: asArray(delta.tool_calls).map((call) => asRecord(call)),
		finishReason: asString(choice.finish_reason),
	}
}

type StreamedCall = { index: number; id: string }

/**
 * The call a fragment continues, if any. Fragments are matched by index, but
 * some compatible providers send every parallel call with index 0 (or none),
 * so a different id at the same index is a new call.
 */
function findCall<T extends StreamedCall>(calls: T[], fragment: Record<string, unknown>): T | undefined {
	const index = asNumber(fragment.index)
	const id = asString(fragment.id)
	const known = calls.findLast((call) => call.index === index)
	return known && (id === "" || known.id === "" || known.id === id) ? known : undefined
}

function openaiFramer(options: { model: string; id?: string; usageFrame?: boolean }): ClientFramer {
	return {
		start: () => "",
		chunk: (chunk) => formatSse({ data: JSON.stringify(chunk) }),
		finish: (usage) => {
			if (!options.usageFrame || !usage) return sseDone()
			const frame = {
				id: options.id ?? `chatcmpl-${randomHex(12)}`,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model: options.model,
				choices: [],
				usage,
			}
			return formatSse({ data: JSON.stringify(frame) }) + sseDone()
		},
	}
}

/**
 * Responses API framing: every event keeps its `event:` name, as OpenAI sends
 * it, and the stream ends after the terminal event with no [DONE] sentinel.
 * Streams forwarded in the client's own dialect are written the same way;
 * Gemini frames have no type and therefore no event name.
 */
function responsesFramer(): ClientFramer {
	return {
		start: () => "",
		chunk: (chunk) => formatSse({ event: asString(chunk.type) || null, data: JSON.stringify(chunk) }),
		finish: () => "",
	}
}

/**
 * Gemini frames are whole response objects, and the stream simply stops.
 * Sending a [DONE] sentinel here would be a parse error for the client.
 *
 * Gemini has no partial function call either. Other providers send the name
 * first and the arguments in fragments, so a call is held until the message
 * finishes and is then sent complete.
 */
function geminiFramer(): ClientFramer {
	let sawFinish = false
	let refused = false
	const pendingCalls: Array<StreamedCall & { name: string; args: string }> = []

	function takeCalls(): Array<Record<string, unknown>> {
		const parts = pendingCalls.splice(0).filter((call) => call.name !== "").map(({ name, args }) => {
			let parsed: unknown = {}
			try {
				parsed = JSON.parse(args || "{}")
			} catch {
				// Truncated arguments cannot be repaired here.
			}
			return { functionCall: { name, args: parsed } }
		})
		return parts
	}

	return {
		start: () => "",

		chunk: (chunk) => {
			const { content, refusal, reasoning, toolCalls, finishReason } = readDelta(chunk)
			const parts: Array<Record<string, unknown>> = []
			if (reasoning !== "") parts.push({ text: reasoning, thought: true })
			if (content !== "") parts.push({ text: content })
			if (refusal !== "") {
				refused = true
				parts.push({ text: refusal })
			}
			for (const call of toolCalls) {
				const fn = asRecord(call.function)
				let pending = findCall(pendingCalls, call)
				if (!pending) {
					pending = { index: asNumber(call.index), id: asString(call.id), name: "", args: "" }
					pendingCalls.push(pending)
				}
				pending.name ||= asString(fn.name)
				pending.args += asString(fn.arguments)
			}
			if (finishReason !== "") parts.push(...takeCalls())

			if (parts.length === 0 && finishReason === "") return ""

			const candidate: Record<string, unknown> = {
				content: { role: "model", parts },
				index: 0,
			}
			if (finishReason !== "") {
				candidate.finishReason = refused ? "SAFETY" : finishReasonToGemini(finishReason)
				sawFinish = true
			}
			return formatSse({ data: JSON.stringify({ candidates: [candidate] }) })
		},

		finish: (usage) => {
			const payload: Record<string, unknown> = {}
			if (!sawFinish) {
				payload.candidates = [
					{ content: { role: "model", parts: takeCalls() }, finishReason: "STOP", index: 0 },
				]
			}
			if (usage) {
				const reasoning = asNumber(asRecord(usage.completion_tokens_details).reasoning_tokens)
				const completion = asNumber(usage.completion_tokens)
				payload.usageMetadata = {
					promptTokenCount: asNumber(usage.prompt_tokens),
					candidatesTokenCount: Math.max(0, completion - reasoning),
					thoughtsTokenCount: reasoning,
					totalTokenCount: asNumber(usage.total_tokens),
					cachedContentTokenCount: asNumber(
						asRecord(usage.prompt_tokens_details).cached_tokens,
					),
				}
			}
			return Object.keys(payload).length === 0 ? "" : formatSse({ data: JSON.stringify(payload) })
		},
	}
}

/**
 * Anthropic framing.
 *
 * Blocks are opened lazily, because the index a tool call gets depends on
 * whether any text arrived first. They are strictly sequential: a block is
 * closed before the next one opens, because clients act on a block (show the
 * text, run the tool) when it closes. The last one is closed in finish(), so
 * an upstream that dies mid-block still produces a well-formed stream.
 */
function anthropicFramer(options: { model: string; id?: string }): ClientFramer {
	const messageId = options.id ?? `msg_${randomHex(12)}`
	const toolBlocks: Array<StreamedCall & { block: number }> = []
	let nextIndex = 0
	/** The one block that is open, if any. */
	let current: { index: number; text: boolean } | null = null
	let stopReason = "end_turn"
	let refused = false
	let closed = false

	function frame(event: string, payload: Record<string, unknown>): string {
		return formatSse({ event, data: JSON.stringify({ type: event, ...payload }) })
	}

	function closeBlock(): string {
		if (current === null) return ""
		const { index } = current
		current = null
		return frame("content_block_stop", { index })
	}

	function openBlock(contentBlock: Record<string, unknown>): string {
		const closing = closeBlock()
		current = { index: nextIndex++, text: contentBlock.type === "text" }
		return closing + frame("content_block_start", { index: current.index, content_block: contentBlock })
	}

	return {
		start: () =>
			frame("message_start", {
				message: {
					id: messageId,
					type: "message",
					role: "assistant",
					model: options.model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			}),

		chunk: (chunk) => {
			const { content: said, refusal, toolCalls, finishReason } = readDelta(chunk)
			let out = ""

			// A refusal is streamed in a field of its own; here it is what was said.
			if (refusal !== "") refused = true
			const content = said + refusal
			if (content !== "") {
				if (!current?.text) out += openBlock({ type: "text", text: "" })
				out += frame("content_block_delta", {
					index: current!.index,
					delta: { type: "text_delta", text: content },
				})
			}

			for (const call of toolCalls) {
				const fn = asRecord(call.function)
				let known = findCall(toolBlocks, call)

				if (!known) {
					known = { index: asNumber(call.index), id: asString(call.id), block: nextIndex }
					toolBlocks.push(known)
					out += openBlock({
						type: "tool_use",
						id: known.id || `toolu_${randomHex(8)}`,
						name: asString(fn.name),
						input: {},
					})
				}

				const partial = asString(fn.arguments)
				if (partial !== "") {
					out += frame("content_block_delta", {
						index: known.block,
						delta: { type: "input_json_delta", partial_json: partial },
					})
				}
			}

			if (finishReason !== "") {
				stopReason = stopReasonFromOpenai(finishReason, { toolCall: toolBlocks.length > 0, refusal: refused })
			}
			return out
		},

		finish: (usage) => {
			if (closed) return ""
			closed = true
			let out = closeBlock()

			// The input count was not known at message_start, so it is reported
			// here, with the cached part backed out as Anthropic counts it.
			const prompt = asNumber(usage?.prompt_tokens)
			const cached = asNumber(asRecord(usage?.prompt_tokens_details).cached_tokens)
			out += frame("message_delta", {
				delta: { stop_reason: stopReason, stop_sequence: null },
				usage: {
					input_tokens: Math.max(0, prompt - cached),
					cache_read_input_tokens: cached,
					output_tokens: asNumber(usage?.completion_tokens),
				},
			})
			out += frame("message_stop", {})
			return out
		},
	}
}

/** Builds the framer for the dialect the client opened the stream in. */
export function createClientFramer(
	dialect: Dialect,
	options: {
		model: string
		id?: string
		responses?: boolean
		native?: boolean
		/** The client asked for a usage frame and the upstream does not send one. */
		usageFrame?: boolean
	},
): ClientFramer {
	if (options.responses || options.native) return responsesFramer()
	switch (dialect) {
		case "anthropic":
			return anthropicFramer(options)
		case "gemini":
			return geminiFramer()
		default:
			return openaiFramer(options)
	}
}
