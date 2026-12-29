/**
 * Gemini <-> OpenAI conversion.
 *
 * Gemini differs from both other dialects in ways that matter:
 *
 * - There is no system role. Instructions live in a separate
 *   systemInstruction field, so the same structural discipline as the
 *   Anthropic converter applies - systemInstruction is only ever populated
 *   from a system-role message, never from user text (GW-012).
 * - The assistant role is called "model".
 * - Tool results are parts inside a normal turn, not a distinct role.
 * - Token accounting has two traps. promptTokenCount *includes* cached
 *   tokens, so adding them again would double count. candidatesTokenCount
 *   *excludes* thoughtsTokenCount, so ignoring it loses every reasoning token
 *   on a thinking model: the upstream charges for them and the gateway would
 *   bill nothing.
 */

import { config } from "../config/env.ts"
import { invalidRequest } from "../http/errors.ts"
import { asArray, asNumber, asRecord, asString, isPlainObject, sanitizeParsed } from "../util/json.ts"
import { randomHex } from "../util/crypto.ts"
import { parseSseData } from "./sse.ts"
import type { SseEvent } from "./sse.ts"

const OPENAI_ROLES = new Set(["system", "developer", "user", "assistant", "tool", "function"])

const HARM_CATEGORIES = [
	"HARM_CATEGORY_HARASSMENT",
	"HARM_CATEGORY_HATE_SPEECH",
	"HARM_CATEGORY_SEXUALLY_EXPLICIT",
	"HARM_CATEGORY_DANGEROUS_CONTENT",
	"HARM_CATEGORY_CIVIC_INTEGRITY",
]

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000)
}

/** Gemini finish reasons in OpenAI's vocabulary. */
export function finishReasonFromGemini(reason: unknown, hasToolCall = false): string | null {
	const value = asString(reason)
	if (value === "") return null
	switch (value) {
		case "STOP":
			return hasToolCall ? "tool_calls" : "stop"
		case "MAX_TOKENS":
			return "length"
		case "SAFETY":
		case "RECITATION":
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
			return "content_filter"
		default:
			return "stop"
	}
}

export function finishReasonToGemini(reason: unknown): string {
	switch (asString(reason)) {
		case "length":
			return "MAX_TOKENS"
		case "content_filter":
			return "SAFETY"
		default:
			return "STOP"
	}
}

/** OpenAI content -> Gemini parts. */
function toGeminiParts(content: unknown): Array<Record<string, unknown>> {
	if (typeof content === "string") {
		return content === "" ? [] : [{ text: content }]
	}
	const parts: Array<Record<string, unknown>> = []
	for (const raw of asArray(content)) {
		const part = asRecord(raw)
		const type = asString(part.type)
		if (type === "text") {
			const text = asString(part.text)
			if (text !== "") parts.push({ text })
			continue
		}
		if (type === "image_url") {
			const url = asString(asRecord(part.image_url).url)
			if (url === "") continue
			const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(url)
			parts.push(
				dataUrl
					? { inlineData: { mimeType: dataUrl[1], data: dataUrl[2] } }
					: { fileData: { mimeType: "image/*", fileUri: url } },
			)
			continue
		}
		if (type === "input_audio") {
			const { data, format } = asRecord(part.input_audio)
			if (asString(data) !== "") {
				parts.push({ inlineData: { mimeType: `audio/${asString(format) || "wav"}`, data } })
			}
			continue
		}
		if (type === "file") {
			const inline = /^data:([^;,]+);base64,(.*)$/s.exec(asString(asRecord(part.file).file_data))
			if (inline) parts.push({ inlineData: { mimeType: inline[1], data: inline[2] } })
		}
	}
	return parts
}

/** Gemini parts -> the pieces an OpenAI message is assembled from. */
function fromGeminiParts(parts: unknown): {
	text: string
	reasoning: string
	toolCalls: Array<Record<string, unknown>>
} {
	let text = ""
	let reasoning = ""
	const toolCalls: Array<Record<string, unknown>> = []

	for (const raw of asArray(parts)) {
		const part = asRecord(raw)
		const functionCall = field(part, "functionCall")
		if (functionCall !== undefined) {
			const call = asRecord(functionCall)
			const signature = asString(field(part, "thoughtSignature"))
			toolCalls.push({
				id: `call_${randomHex(8)}`,
				type: "function",
				function: {
					name: asString(call.name),
					arguments: JSON.stringify(call.args ?? {}),
				},
				// Where Google's own OpenAI-compatible endpoint puts it, so that
				// clients which send it back there do so here as well.
				...(signature === "" ? {} : {
					extra_content: { google: { thought_signature: signature } },
				}),
			})
			continue
		}
		if (part.text !== undefined) {
			// Gemini marks reasoning with a thought flag on an ordinary text part.
			if (part.thought === true) reasoning += asString(part.text)
			else text += asString(part.text)
		}
	}
	return { text, reasoning, toolCalls }
}

function parseArguments(value: unknown): Record<string, unknown> {
	if (isPlainObject(value)) return value
	const text = asString(value)
	if (text === "") return {}
	try {
		const parsed = JSON.parse(text) as unknown
		return isPlainObject(parsed) ? sanitizeParsed(parsed) : {}
	} catch {
		return {}
	}
}

/** How many nodes a converted schema may have once its references are inlined. */
const MAX_SCHEMA_NODES = 5_000

type SchemaContext = { defs: Record<string, unknown>; open: Set<string>; nodes: number }

/**
 * Converts JSON Schema into the subset Gemini accepts.
 *
 * Gemini takes a narrow subset of OpenAPI schema. Forwarding a full JSON
 * Schema produces a 400 that looks like a gateway fault, so unsupported
 * keywords are dropped here. What it can express differently is rewritten:
 * a null alternative becomes `nullable`, a constant a one-value enum, and a
 * reference is replaced by what it refers to. Dropping those instead would
 * leave a parameter without a type, which Gemini then fills with an object.
 *
 * The walk is bounded in depth and in size because a schema is user input: a
 * self-referential one would otherwise recurse forever, and a small one whose
 * references fan out would grow without limit (GW-022).
 */
export function toGeminiSchema(schema: unknown, depth = 0, context?: SchemaContext): Record<string, unknown> {
	if (depth > config.maxJsonDepth || !isPlainObject(schema)) return { type: "object" }
	const root = context ?? { defs: { ...asRecord(schema.definitions), ...asRecord(schema.$defs) }, open: new Set(), nodes: 0 }
	if (++root.nodes > MAX_SCHEMA_NODES) return { type: "object" }

	const reference = /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(asString(schema.$ref))?.[1]
	if (reference !== undefined) {
		if (root.open.has(reference)) return { type: "object" }
		root.open.add(reference)
		const { $ref: _ref, ...beside } = schema
		const out = toGeminiSchema({ ...asRecord(root.defs[reference]), ...beside }, depth + 1, root)
		root.open.delete(reference)
		return out
	}

	const out: Record<string, unknown> = {}
	for (const key of ["type", "format", "description", "nullable", "required"]) {
		if (schema[key] !== undefined) out[key] = schema[key]
	}
	if (isPlainObject(schema.properties)) {
		out.properties = Object.fromEntries(Object.entries(schema.properties)
			.map(([name, child]) => [name, toGeminiSchema(child, depth + 1, root)]))
	}
	if (schema.items !== undefined) out.items = toGeminiSchema(schema.items, depth + 1, root)

	// The enum is a list of strings; anything else in it fails the request.
	const values = schema.const !== undefined ? [schema.const] : asArray(schema.enum)
	const strings = values.filter((value) => typeof value === "string")
	if (strings.length > 0) out.enum = strings
	if (values.includes(null)) out.nullable = true

	const types = asArray(schema.type)
	const alternatives = types.length > 0
		? types.map((type) => ({ type }))
		: asArray(schema.anyOf ?? schema.oneOf ?? schema.allOf)
	if (alternatives.length > 0) {
		delete out.type
		const real = alternatives.filter((option) => asRecord(option).type !== "null")
		if (real.length < alternatives.length) out.nullable = true
		if (real.length === 1) return { ...toGeminiSchema(real[0], depth + 1, root), ...out }
		if (real.length > 1) return { ...out, anyOf: real.map((option) => toGeminiSchema(option, depth + 1, root)) }
	}

	if (out.type === undefined) out.type = strings.length > 0 ? "string" : "object"
	return out
}

function safetySettings(): Array<Record<string, unknown>> | undefined {
	if (!config.geminiSafetyOff) return undefined
	return HARM_CATEGORIES.map((category) => ({ category, threshold: "BLOCK_NONE" }))
}

/**
 * A Gemini request for a Gemini channel: forwarded as sent. Only the model
 * names that must agree with the path change, and the operator's safety
 * override still applies.
 */
export function geminiNativeRequest(body: unknown, model: string, generate = true): Record<string, unknown> {
	const named = (value: unknown): Record<string, unknown> => {
		const record = asRecord(value)
		return asString(record.model) === "" ? { ...record } : { ...record, model: `models/${model}` }
	}
	const out = named(body)
	if (isPlainObject(out.generateContentRequest)) out.generateContentRequest = named(out.generateContentRequest)
	if (Array.isArray(out.requests)) out.requests = out.requests.map(named)
	const safety = generate ? safetySettings() : undefined
	if (safety) {
		delete out.safety_settings
		out.safetySettings = safety
	}
	return out
}

/**
 * From Gemini 3 on, the first function call of a turn has to carry the
 * signature it was issued with, or the request is refused. Many clients drop
 * the field, and a call made by another provider never had one; this is the
 * value Google documents for both cases.
 */
const NEEDS_SIGNATURE = /gemini-(?:[3-9]|\d\d)/i
const NO_SIGNATURE = "skip_thought_signature_validator"

/** OpenAI chat request -> Gemini generateContent request. */
export function openaiToGeminiRequest(body: unknown): Record<string, unknown> {
	const input = sanitizeParsed(asRecord(body))
	const contents: Array<Record<string, unknown>> = []
	const systemParts: Array<Record<string, unknown>> = []
	// Gemini keys a function response by the function's name, but an OpenAI tool
	// message only carries the call id. Remember which name each id belonged to.
	const callNames = new Map<string, string>()

	for (const raw of asArray(input.messages)) {
		const message = asRecord(raw)
		const role = asString(message.role)
		if (!OPENAI_ROLES.has(role)) {
			throw invalidRequest(`unsupported message role "${role}"`, "messages")
		}

		if (role === "system" || role === "developer") {
			systemParts.push(...toGeminiParts(message.content))
			continue
		}

		if (role === "tool" || role === "function") {
			// Gemini keys a tool result by function name, not by call id.
			const callId = asString(message.tool_call_id)
			const name = asString(message.name) || callNames.get(callId) || callId
			appendContent(contents, "user", [
				{
					functionResponse: {
						name,
						response: { content: textOf(message.content) },
					},
				},
			])
			continue
		}

		const parts = toGeminiParts(message.content)
		if (role === "assistant") {
			for (const [position, rawCall] of asArray(message.tool_calls).entries()) {
				const call = asRecord(rawCall)
				const fn = asRecord(call.function)
				const fnName = asString(fn.name)
				if (asString(call.id) !== "") callNames.set(asString(call.id), fnName)
				const signature = asString(asRecord(asRecord(call.extra_content).google).thought_signature) ||
					(position === 0 && NEEDS_SIGNATURE.test(asString(input.model)) ? NO_SIGNATURE : "")
				parts.push({
					functionCall: { name: fnName, args: parseArguments(fn.arguments) },
					...(signature === "" ? {} : { thoughtSignature: signature }),
				})
			}
		}
		if (parts.length > 0) appendContent(contents, role === "assistant" ? "model" : "user", parts)
	}

	const generationConfig: Record<string, unknown> = {}
	// OpenAI documents null as "use the default", which zero is not.
	if (typeof input.temperature === "number") generationConfig.temperature = input.temperature
	if (typeof input.top_p === "number") generationConfig.topP = input.top_p
	const maxTokens = asNumber(input.max_tokens) || asNumber(input.max_completion_tokens)
	if (maxTokens > 0) generationConfig.maxOutputTokens = maxTokens
	if (input.stop !== undefined) {
		generationConfig.stopSequences =
			typeof input.stop === "string" ? [input.stop] : asArray(input.stop)
	}
	const responseFormat = asRecord(input.response_format)
	if (responseFormat.type === "json_object" || responseFormat.type === "json_schema") {
		generationConfig.responseMimeType = "application/json"
		const schema = asRecord(responseFormat.json_schema).schema
		if (isPlainObject(schema)) generationConfig.responseSchema = toGeminiSchema(schema)
	}

	const out: Record<string, unknown> = { contents }
	if (systemParts.length > 0) out.systemInstruction = { parts: systemParts }
	if (Object.keys(generationConfig).length > 0) out.generationConfig = generationConfig

	const tools = asArray(input.tools)
	if (tools.length > 0) {
		out.tools = [
			{
				functionDeclarations: tools.map((rawTool) => {
					const fn = asRecord(asRecord(rawTool).function)
					return {
						name: asString(fn.name),
						description: asString(fn.description),
						parameters: toGeminiSchema(fn.parameters),
					}
				}),
			},
		]
	}

	const choice = input.tool_choice
	if (choice !== undefined) {
		const mode =
			choice === "required" ? "ANY" : choice === "none" ? "NONE" : choice === "auto" ? "AUTO" : null
		if (mode) out.toolConfig = { functionCallingConfig: { mode } }
		else {
			const name = asString(asRecord(asRecord(choice).function).name)
			if (name) {
				out.toolConfig = {
					functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] },
				}
			}
		}
	}

	const safety = safetySettings()
	if (safety) out.safetySettings = safety

	return out
}

/** The text of an OpenAI content value, whether a string or an array of parts. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content
	return asArray(content)
		.map((raw) => asRecord(raw))
		.filter((part) => asString(part.type) === "text")
		.map((part) => asString(part.text))
		.join("")
}

function appendContent(
	contents: Array<Record<string, unknown>>,
	role: string,
	parts: Array<Record<string, unknown>>,
): void {
	const last = contents[contents.length - 1]
	if (last && last.role === role) {
		; (last.parts as Array<Record<string, unknown>>).push(...parts)
		return
	}
	contents.push({ role, parts })
}

/**
 * Gemini usage -> OpenAI usage.
 *
 * promptTokenCount already includes cached tokens, so they are reported as a
 * detail and not added again. Reasoning is the opposite: thoughtsTokenCount
 * sits outside candidatesTokenCount and has to be added or it is billed as
 * zero.
 */
export function usageFromGemini(raw: unknown): Record<string, unknown> {
	const usage = asRecord(raw)
	const prompt = asNumber(usage.promptTokenCount)
	const cached = asNumber(usage.cachedContentTokenCount)
	const reasoning = asNumber(usage.thoughtsTokenCount)
	const completion = asNumber(usage.candidatesTokenCount) + reasoning
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: prompt + completion,
		prompt_tokens_details: { cached_tokens: cached },
		completion_tokens_details: { reasoning_tokens: reasoning },
	}
}

/** Gemini generateContent response -> OpenAI chat completion. */
export function geminiToOpenaiResponse(body: unknown, requestedModel?: string): Record<string, unknown> {
	const input = sanitizeParsed(asRecord(body))
	const candidates = asArray(input.candidates)

	// A prompt blocked before generation returns no candidates at all.
	if (candidates.length === 0) {
		const blockReason = asString(asRecord(input.promptFeedback).blockReason)
		return {
			id: `chatcmpl-${randomHex(12)}`,
			object: "chat.completion",
			created: nowSeconds(),
			model: requestedModel || asString(input.modelVersion),
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "" },
					finish_reason: blockReason === "" ? "stop" : "content_filter",
				},
			],
			usage: usageFromGemini(input.usageMetadata),
		}
	}

	const choices = candidates.map((rawCandidate, index) => {
		const candidate = asRecord(rawCandidate)
		const { text, reasoning, toolCalls } = fromGeminiParts(asRecord(candidate.content).parts)
		const message: Record<string, unknown> = {
			role: "assistant",
			content: text === "" && toolCalls.length > 0 ? null : text,
		}
		if (toolCalls.length > 0) message.tool_calls = toolCalls
		if (reasoning !== "") message.reasoning_content = reasoning
		return {
			index: asNumber(candidate.index) || index,
			message,
			finish_reason: finishReasonFromGemini(candidate.finishReason, toolCalls.length > 0) ?? "stop",
		}
	})

	return {
		id: `chatcmpl-${randomHex(12)}`,
		object: "chat.completion",
		created: nowSeconds(),
		// GW-013: the client is told the model it asked for.
		model: requestedModel || asString(input.modelVersion),
		choices,
		usage: usageFromGemini(input.usageMetadata),
	}
}

/** Gemini text, image, audio and PDF parts as OpenAI parts, in order. */
function userPartsFromGemini(parts: unknown): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = []
	for (const raw of asArray(parts)) {
		const part = asRecord(raw)
		if (asString(part.text) !== "" && part.thought !== true) out.push({ type: "text", text: asString(part.text) })
		const inline = asRecord(part.inlineData ?? part.inline_data)
		const mimeType = asString(inline.mimeType ?? inline.mime_type)
		const data = asString(inline.data)
		if (mimeType.startsWith("image/") && data) {
			out.push({ type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } })
			continue
		}
		// The two formats OpenAI takes; anything else it would refuse.
		const audio = /^audio\/(wav|mp3|mpeg)$/.exec(mimeType)?.[1]
		if (audio && data) {
			out.push({ type: "input_audio", input_audio: { data, format: audio === "wav" ? "wav" : "mp3" } })
			continue
		}
		if (mimeType === "application/pdf" && data) {
			out.push({ type: "file", file: { filename: "document.pdf", file_data: `data:application/pdf;base64,${data}` } })
			continue
		}
		const file = asRecord(part.fileData ?? part.file_data)
		const uri = asString(file.fileUri ?? file.file_uri)
		if (uri && asString(file.mimeType ?? file.mime_type).startsWith("image/")) {
			out.push({ type: "image_url", image_url: { url: uri } })
		}
	}
	return out
}

/**
 * A field under its camelCase name or, failing that, its snake_case one. The
 * API takes both, and Google's own curl examples use the second.
 */
function field(record: Record<string, unknown>, name: string): unknown {
	return record[name] ?? record[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)]
}

/** Schema keywords Gemini writes as strings because they are 64-bit there. */
const COUNTS = new Set(["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"])

/**
 * Gemini schema -> JSON Schema. The two differ in the spelling of the types,
 * which JSON Schema has in lower case, and in `nullable`.
 */
function fromGeminiSchema(schema: unknown, depth = 0): Record<string, unknown> {
	if (depth > config.maxJsonDepth || !isPlainObject(schema)) return { type: "object" }
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(schema)) {
		if (key === "nullable" || key === "propertyOrdering" || key === "example") continue
		if (key === "type") out.type = asString(value).toLowerCase()
		else if (key === "items") out.items = fromGeminiSchema(value, depth + 1)
		else if (key === "anyOf") out.anyOf = asArray(value).map((option) => fromGeminiSchema(option, depth + 1))
		else if (key === "properties") {
			out.properties = Object.fromEntries(Object.entries(asRecord(value))
				.map(([name, child]) => [name, fromGeminiSchema(child, depth + 1)]))
		} else out[key] = COUNTS.has(key) ? Number(value) : value
	}
	if (schema.nullable === true && typeof out.type === "string") out.type = [out.type, "null"]
	return out
}

/** Gemini generateContent request -> OpenAI chat request. */
export function geminiToOpenaiRequest(body: unknown, model: string): Record<string, unknown> {
	const input = sanitizeParsed(asRecord(body))
	const messages: Array<Record<string, unknown>> = []

	const systemText = asArray(asRecord(field(input, "systemInstruction")).parts)
		.map((part) => asString(asRecord(part).text))
		.filter((text) => text !== "")
		.join("\n")
	if (systemText !== "") messages.push({ role: "system", content: systemText })

	// OpenAI requires each tool message to answer a tool_call id from the
	// preceding assistant turn. Gemini has no ids, so derive stable ones and
	// hand them back out to the matching functionResponse, in order.
	const pendingIds = new Map<string, string[]>()
	let callSeq = 0

	for (const raw of asArray(input.contents)) {
		const content = asRecord(raw)
		const geminiRole = asString(content.role)
		if (geminiRole !== "" && geminiRole !== "user" && geminiRole !== "model") {
			throw invalidRequest(`unsupported content role "${geminiRole}"`, "contents")
		}
		const role = geminiRole === "model" ? "assistant" : "user"

		// Function responses become their own tool messages.
		for (const rawPart of asArray(content.parts)) {
			const part = asRecord(rawPart)
			const functionResponse = field(part, "functionResponse")
			if (functionResponse === undefined) continue
			const response = asRecord(functionResponse)
			const fnName = asString(response.name)
			const queue = pendingIds.get(fnName) ?? []
			messages.push({
				role: "tool",
				tool_call_id: queue.shift() ?? fnName,
				name: fnName,
				content: JSON.stringify(response.response ?? {}),
			})
		}

		const { text, toolCalls } = fromGeminiParts(content.parts)
		for (const call of toolCalls) {
			const fnName = asString(asRecord(call.function).name)
			const id = `call_${++callSeq}_${fnName.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}`
			call.id = id
			const queue = pendingIds.get(fnName) ?? []
			queue.push(id)
			pendingIds.set(fnName, queue)
		}
		// Inline images used to be dropped, so a vision request reached an
		// OpenAI channel as text only. They keep their place in the text.
		const parts = role === "user" ? userPartsFromGemini(content.parts) : []
		const plain = parts.every((part) => part.type === "text")
		if (text === "" && toolCalls.length === 0 && plain) continue
		const message: Record<string, unknown> = {
			role,
			content: plain ? (text === "" ? null : text) : parts,
		}
		if (toolCalls.length > 0) message.tool_calls = toolCalls
		messages.push(message)
	}

	const generation = asRecord(field(input, "generationConfig"))
	const out: Record<string, unknown> = { model, messages }
	const topP = field(generation, "topP")
	const maxOutputTokens = field(generation, "maxOutputTokens")
	const stopSequences = field(generation, "stopSequences")
	if (typeof generation.temperature === "number") out.temperature = generation.temperature
	if (typeof topP === "number") out.top_p = topP
	if (typeof maxOutputTokens === "number") out.max_tokens = maxOutputTokens
	if (stopSequences !== undefined) out.stop = asArray(stopSequences)

	if (field(generation, "responseMimeType") === "application/json") {
		const jsonSchema = field(generation, "responseJsonSchema")
		const ownSchema = field(generation, "responseSchema")
		const schema = isPlainObject(jsonSchema) ? jsonSchema : isPlainObject(ownSchema) ? fromGeminiSchema(ownSchema) : null
		if (schema) out.response_format = { type: "json_schema", json_schema: { name: "response", schema } }
		// OpenAI refuses this mode unless the prompt itself mentions JSON.
		else if (/json/i.test(JSON.stringify(messages))) out.response_format = { type: "json_object" }
	}

	const declarations = asArray(input.tools).flatMap((tool) =>
		asArray(field(asRecord(tool), "functionDeclarations")),
	)
	if (declarations.length > 0) {
		out.tools = declarations.map((rawFn) => {
			const fn = asRecord(rawFn)
			const jsonSchema = field(fn, "parametersJsonSchema")
			return {
				type: "function",
				function: {
					name: asString(fn.name),
					description: asString(fn.description),
					parameters: isPlainObject(jsonSchema)
						? jsonSchema
						: isPlainObject(fn.parameters) ? fromGeminiSchema(fn.parameters) : { type: "object" },
				},
			}
		})

		const calling = asRecord(field(asRecord(field(input, "toolConfig")), "functionCallingConfig"))
		const allowed = asArray(field(calling, "allowedFunctionNames"))
		const mode = asString(calling.mode).toUpperCase()
		if (mode === "NONE") out.tool_choice = "none"
		if (mode === "AUTO") out.tool_choice = "auto"
		if (mode === "ANY") {
			out.tool_choice = allowed.length === 1
				? { type: "function", function: { name: asString(allowed[0]) } }
				: "required"
		}
	}

	return out
}

/** OpenAI chat completion -> Gemini generateContent response. */
export function openaiToGeminiResponse(body: unknown, requestedModel?: string): Record<string, unknown> {
	const input = sanitizeParsed(asRecord(body))
	const usage = asRecord(input.usage)
	const reasoning = asNumber(asRecord(usage.completion_tokens_details).reasoning_tokens)
	const completion = asNumber(usage.completion_tokens)

	const candidates = asArray(input.choices).map((rawChoice, index) => {
		const choice = asRecord(rawChoice)
		const message = asRecord(choice.message)
		const parts: Array<Record<string, unknown>> = []
		// OpenAI puts a refusal in a field of its own and leaves the content empty.
		const refusal = asString(message.refusal)
		const text = asString(message.content) || refusal
		if (text !== "") parts.push({ text })
		for (const rawCall of asArray(message.tool_calls)) {
			const fn = asRecord(asRecord(rawCall).function)
			parts.push({
				functionCall: { name: asString(fn.name), args: parseArguments(fn.arguments) },
			})
		}
		return {
			content: { role: "model", parts },
			finishReason: refusal !== "" ? "SAFETY" : finishReasonToGemini(choice.finish_reason),
			index: asNumber(choice.index) || index,
			safetyRatings: [],
		}
	})

	return {
		candidates,
		modelVersion: requestedModel || asString(input.model),
		usageMetadata: {
			promptTokenCount: asNumber(usage.prompt_tokens),
			// Gemini keeps reasoning outside the candidate count.
			candidatesTokenCount: Math.max(0, completion - reasoning),
			thoughtsTokenCount: reasoning,
			totalTokenCount: asNumber(usage.total_tokens),
			cachedContentTokenCount: asNumber(asRecord(usage.prompt_tokens_details).cached_tokens),
		},
	}
}

/**
 * The Google searches behind a grounded reply, which are priced per query and
 * absent from usageMetadata. Google does not charge for empty queries.
 */
export function searchQueriesFromGemini(body: Record<string, unknown>): string[] {
	return asArray(body.candidates)
		.flatMap((candidate) => asArray(asRecord(asRecord(candidate).groundingMetadata).webSearchQueries))
		.filter((query): query is string => typeof query === "string" && query !== "")
}

export type GeminiStreamTranslator = {
	handle: (event: SseEvent) => Array<Record<string, unknown>>
	usage: () => Record<string, unknown>
	/** Calls of tools the provider ran itself, which are priced separately. */
	toolCalls: () => Record<string, number>
	done: () => boolean
}

/**
 * Gemini event stream -> OpenAI chunk stream.
 *
 * Every Gemini frame is a whole response object carrying the newest fragment,
 * and usageMetadata is repeated cumulatively, so the last one seen wins
 * rather than being summed.
 */
export function createGeminiStreamTranslator(options: {
	model: string
	id?: string
}): GeminiStreamTranslator {
	const id = options.id ?? `chatcmpl-${randomHex(12)}`
	const created = nowSeconds()
	let sentRole = false
	let toolCount = 0
	let sawToolCall = false
	let finished = false
	let usageMetadata: Record<string, unknown> = {}
	const queries = new Set<string>()

	function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
		return {
			id,
			object: "chat.completion.chunk",
			created,
			model: options.model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		}
	}

	return {
		handle(event: SseEvent): Array<Record<string, unknown>> {
			const payload = asRecord(parseSseData(event.data) ?? {})
			if (Object.keys(payload).length === 0) return []

			if (payload.usageMetadata !== undefined) {
				usageMetadata = asRecord(payload.usageMetadata)
			}
			if (payload.error !== undefined) {
				finished = true
				return [{ error: payload.error }]
			}
			for (const query of searchQueriesFromGemini(payload)) queries.add(query)

			const out: Array<Record<string, unknown>> = []
			if (!sentRole) {
				sentRole = true
				out.push(chunk({ role: "assistant", content: "" }))
			}

			const candidate = asRecord(asArray(payload.candidates)[0])
			const { text, reasoning, toolCalls } = fromGeminiParts(asRecord(candidate.content).parts)

			if (reasoning !== "") out.push(chunk({ reasoning_content: reasoning }))
			if (text !== "") out.push(chunk({ content: text }))
			for (const call of toolCalls) {
				// Gemini emits a complete call in one frame rather than streaming
				// the arguments, so the whole thing goes out at once.
				out.push(chunk({ tool_calls: [{ ...call, index: toolCount++ }] }))
			}

			if (toolCalls.length > 0) sawToolCall = true
			// The call and the finish reason often arrive in different frames.
			// A refused prompt has no candidate to carry one at all.
			const blocked = asArray(payload.candidates).length === 0 &&
				asString(asRecord(payload.promptFeedback).blockReason) !== ""
			const reason = blocked ? "content_filter" : finishReasonFromGemini(candidate.finishReason, sawToolCall)
			if (reason) {
				finished = true
				out.push(chunk({}, reason))
			}
			return out
		},

		usage(): Record<string, unknown> {
			return usageFromGemini(usageMetadata)
		},

		toolCalls: () => ({ ...(queries.size > 0 ? { google_search: queries.size } : {}) }),

		done(): boolean {
			return finished
		},
	}
}

/**
 * Gemini event stream for a Gemini client: every frame is forwarded, with only
 * the model name corrected. The stream has no terminal marker of its own, so
 * it ends when the upstream closes it.
 */
export function createGeminiNativeStreamTranslator(options: { model: string }): GeminiStreamTranslator {
	const meter = createGeminiStreamTranslator(options)

	return {
		handle(event: SseEvent): Array<Record<string, unknown>> {
			meter.handle(event)
			const payload = parseSseData(event.data)
			if (!isPlainObject(payload)) return []
			if (payload.modelVersion !== undefined) payload.modelVersion = options.model
			return [payload]
		},
		usage: meter.usage,
		toolCalls: meter.toolCalls,
		done: () => false,
	}
}
