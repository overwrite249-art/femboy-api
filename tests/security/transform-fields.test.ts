// Fields that were lost or mistranslated when a request crosses dialects.
import test from "node:test"
import assert from "node:assert/strict"

import { finishReasonFromAnthropic } from "../../lib/transform/anthropic.ts"
import { toGeminiSchema } from "../../lib/transform/gemini.ts"
import { createStreamTranslator, transformRequest, transformResponse } from "../../lib/transform/index.ts"
import type { Dialect } from "../../lib/transform/index.ts"

type Doc = Record<string, unknown>

function convert(from: Dialect, to: Dialect, body: Doc, model = "m"): Doc {
	return transformRequest({ from, to, model, body: { messages: [{ role: "user", content: "hi" }], ...body } })
}

const fn = (parameters?: unknown) => [{ type: "function", function: { name: "f", description: "d", ...(parameters ? { parameters } : {}) } }]

test("a sampling parameter sent as null stays unset instead of becoming zero", () => {
	const body = { temperature: null, top_p: null, max_tokens: 10 }
	const claude = convert("openai", "anthropic", body)
	assert.ok(!("temperature" in claude) && !("top_p" in claude), JSON.stringify(claude))
	const gemini = convert("openai", "gemini", body)
	assert.deepEqual(gemini.generationConfig, { maxOutputTokens: 10 })
	assert.equal(convert("openai", "anthropic", { temperature: 0 }).temperature, 0)
	const back = transformRequest({ from: "gemini", to: "openai", model: "m", body: { contents: [], generationConfig: { temperature: null, topP: null } } })
	assert.ok(!("temperature" in back) && !("top_p" in back))
})

test("a temperature above one is capped for anthropic, whose scale ends there", () => {
	assert.equal(convert("openai", "anthropic", { temperature: 1.7 }).temperature, 1)
	assert.equal(convert("openai", "anthropic", { temperature: 0.3 }).temperature, 0.3)
	const gemini = convert("openai", "gemini", { temperature: 1.7 }).generationConfig as Doc
	assert.equal(gemini.temperature, 1.7)
})

test("a tool declared without a parameter type is still an object for anthropic", () => {
	const schemaOf = (parameters?: unknown) => (convert("openai", "anthropic", { tools: fn(parameters) }).tools as Doc[])[0].input_schema
	assert.deepEqual(schemaOf({}), { type: "object" })
	assert.deepEqual(schemaOf({ properties: { a: { type: "string" } } }), { type: "object", properties: { a: { type: "string" } } })
})

test("a request for one tool call at a time survives in both directions", () => {
	assert.deepEqual(convert("openai", "anthropic", { tools: fn({}), parallel_tool_calls: false }).tool_choice,
		{ type: "auto", disable_parallel_tool_use: true })
	assert.deepEqual(convert("openai", "anthropic", { tools: fn({}), tool_choice: "required", parallel_tool_calls: false }).tool_choice,
		{ type: "any", disable_parallel_tool_use: true })
	assert.deepEqual(convert("openai", "anthropic", { tools: fn({}), tool_choice: "none", parallel_tool_calls: false }).tool_choice, { type: "none" })
	assert.equal(convert("openai", "anthropic", { parallel_tool_calls: false }).tool_choice, undefined)

	const tools = [{ name: "f", input_schema: { type: "object" } }]
	const openai = convert("anthropic", "openai", { max_tokens: 5, tools, tool_choice: { type: "auto", disable_parallel_tool_use: true } })
	assert.equal(openai.parallel_tool_calls, false)
	assert.equal(convert("anthropic", "openai", { max_tokens: 5, tools, tool_choice: { type: "auto" } }).parallel_tool_calls, undefined)
})

test("reasoning models get max_completion_tokens, which is the only limit they accept", () => {
	const limits = (model: string, from: Dialect = "anthropic") => {
		const out = convert(from, "openai", { max_tokens: 77, contents: [], generationConfig: { maxOutputTokens: 77 } }, model)
		return [out.max_tokens, out.max_completion_tokens]
	}
	for (const model of ["o3-mini", "gpt-5", "gpt-5.2-mini", "gpt-6-luna", "openai/o4-mini"]) assert.deepEqual(limits(model), [undefined, 77], model)
	assert.deepEqual(limits("gpt-5", "gemini"), [undefined, 77])
	// Compatible providers only know the older name.
	for (const model of ["gpt-4o", "deepseek-chat", "gpt-oss-120b", "llama3"]) assert.deepEqual(limits(model), [77, undefined], model)
	// An OpenAI client chose for itself.
	assert.equal(convert("openai", "openai", { max_tokens: 77 }, "gpt-5").max_tokens, 77)
})

test("running out of context window is reported as a truncated reply", () => {
	assert.equal(finishReasonFromAnthropic("model_context_window_exceeded"), "length")
})

test("a strict JSON schema is passed on to anthropic", () => {
	const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }
	const out = convert("openai", "anthropic", { response_format: { type: "json_schema", json_schema: { name: "x", strict: true, schema } } })
	assert.deepEqual(out.output_config, { format: { type: "json_schema", schema } })
	assert.equal(convert("openai", "anthropic", { response_format: { type: "json_object" } }).output_config, undefined)
})

test("a JSON schema is passed on to gemini, not only the wish for JSON", () => {
	const schema = { type: "object", properties: { a: { type: ["string", "null"] } }, required: ["a"], additionalProperties: false }
	const out = convert("openai", "gemini", { response_format: { type: "json_schema", json_schema: { name: "x", schema } } })
	assert.deepEqual(out.generationConfig, {
		responseMimeType: "application/json",
		responseSchema: { type: "object", properties: { a: { type: "string", nullable: true } }, required: ["a"] },
	})
})

test("optional, union, constant and referenced types survive the gemini schema subset", () => {
	const out = toGeminiSchema({
		type: "object",
		properties: {
			nullable: { type: ["string", "null"], description: "n" },
			optional: { anyOf: [{ type: "integer" }, { type: "null" }], description: "o" },
			union: { anyOf: [{ type: "string" }, { type: "number" }] },
			either: { type: ["string", "integer"] },
			constant: { const: "x" },
			choice: { enum: ["a", "b"] },
			numbers: { type: "integer", enum: [1, 2] },
			item: { $ref: "#/$defs/Item" },
			items: { type: "array", items: { $ref: "#/$defs/Item" } },
		},
		$defs: { Item: { type: "object", properties: { id: { type: "string" }, parent: { $ref: "#/$defs/Item" } }, required: ["id"] } },
	})
	const item = { type: "object", properties: { id: { type: "string" }, parent: { type: "object" } }, required: ["id"] }
	assert.deepEqual(out, {
		type: "object",
		properties: {
			nullable: { type: "string", nullable: true, description: "n" },
			optional: { type: "integer", nullable: true, description: "o" },
			union: { anyOf: [{ type: "string" }, { type: "number" }] },
			either: { anyOf: [{ type: "string" }, { type: "integer" }] },
			constant: { type: "string", enum: ["x"] },
			choice: { type: "string", enum: ["a", "b"] },
			// Gemini's enum holds strings only; a number there fails the request.
			numbers: { type: "integer" },
			item,
			items: { type: "array", items: item },
		},
	})
})

test("references cannot blow a schema up", () => {
	// Thirty levels that each mention the next one twice: 2^30 when inlined.
	const $defs: Doc = {}
	for (let i = 0; i < 30; i++) $defs[`d${i}`] = { type: "object", properties: { a: { $ref: `#/$defs/d${i + 1}` }, b: { $ref: `#/$defs/d${i + 1}` } } }
	const started = Date.now()
	const out = toGeminiSchema({ $ref: "#/$defs/d0", $defs })
	assert.ok(JSON.stringify(out).length < 2_000_000)
	assert.ok(Date.now() - started < 2_000)
})

test("gemini's own spellings are understood when translating to another provider", () => {
	const body = {
		system_instruction: { parts: [{ text: "Be brief." }] },
		contents: [{ role: "user", parts: [{ text: "hi" }] }],
		generation_config: { max_output_tokens: 9, top_p: 0.5, stop_sequences: ["END"] },
		tools: [{ function_declarations: [{ name: "f", description: "d", parameters: {
			type: "OBJECT",
			properties: { city: { type: "STRING", nullable: true }, tags: { type: "ARRAY", items: { type: "STRING" }, minItems: "1" } },
			required: ["city"], propertyOrdering: ["city", "tags"],
		} }] }],
		tool_config: { function_calling_config: { mode: "ANY", allowed_function_names: ["f"] } },
	}
	const out = transformRequest({ from: "gemini", to: "openai", model: "m", body })
	assert.deepEqual((out.messages as Doc[])[0], { role: "system", content: "Be brief." })
	assert.equal(out.max_tokens, 9)
	assert.equal(out.top_p, 0.5)
	assert.deepEqual(out.stop, ["END"])
	assert.deepEqual(((out.tools as Doc[])[0].function as Doc).parameters, {
		type: "object",
		properties: { city: { type: ["string", "null"] }, tags: { type: "array", items: { type: "string" }, minItems: 1 } },
		required: ["city"],
	})
	assert.deepEqual(out.tool_choice, { type: "function", function: { name: "f" } })
})

test("a gemini client's tool mode and JSON output reach an openai channel", () => {
	const convertGemini = (extra: Doc) => transformRequest({ from: "gemini", to: "openai", model: "m", body: { contents: [{ role: "user", parts: [{ text: "answer in JSON" }] }], ...extra } })
	const tools = [{ functionDeclarations: [{ name: "f", parametersJsonSchema: { type: "object", properties: { a: { type: "string" } } } }, { name: "g" }] }]
	const mode = (functionCallingConfig: Doc) => convertGemini({ tools, toolConfig: { functionCallingConfig } }).tool_choice
	assert.equal(mode({ mode: "NONE" }), "none")
	assert.equal(mode({ mode: "AUTO" }), "auto")
	assert.equal(mode({ mode: "ANY" }), "required")
	assert.equal(mode({ mode: "ANY", allowedFunctionNames: ["f", "g"] }), "required")
	assert.deepEqual(((convertGemini({ tools }).tools as Doc[])[0].function as Doc).parameters, { type: "object", properties: { a: { type: "string" } } })

	const json = { responseMimeType: "application/json" }
	assert.deepEqual(convertGemini({ generationConfig: json }).response_format, { type: "json_object" })
	assert.deepEqual(convertGemini({ generationConfig: { ...json, responseSchema: { type: "OBJECT", properties: { a: { type: "STRING" } } } } }).response_format,
		{ type: "json_schema", json_schema: { name: "response", schema: { type: "object", properties: { a: { type: "string" } } } } })
	// OpenAI refuses json_object unless the prompt mentions JSON.
	assert.equal(transformRequest({ from: "gemini", to: "openai", model: "m", body: { contents: [{ parts: [{ text: "hi" }] }], generationConfig: json } }).response_format, undefined)
})

test("gemini thought signatures make the round trip through an openai client", () => {
	const part = { functionCall: { name: "f", args: { a: 1 } }, thoughtSignature: "c2ln" }
	const extra = { google: { thought_signature: "c2ln" } }
	const body = { candidates: [{ content: { parts: [part] }, finishReason: "STOP" }] }
	const buffered = transformResponse({ from: "gemini", to: "openai", body, requestedModel: "m" })
	const message = (buffered.choices as Doc[])[0].message as Doc
	assert.deepEqual((message.tool_calls as Doc[])[0].extra_content, extra)

	const translator = createStreamTranslator({ from: "gemini", model: "m" })
	const chunks = translator.handle({ event: null, data: JSON.stringify(body), id: null, retry: null, comment: null })
	const calls = chunks.flatMap((chunk) => ((chunk.choices as Doc[])[0].delta as Doc).tool_calls as Doc[] ?? [])
	assert.deepEqual(calls[0].extra_content, extra)

	const history = [{ role: "user", content: "go" }, message, { role: "tool", tool_call_id: (message.tool_calls as Doc[])[0].id, content: "ok" }]
	const next = convert("openai", "gemini", { messages: history }, "gemini-3-pro")
	assert.deepEqual(((next.contents as Doc[])[1].parts as Doc[])[0], part)
})

test("a tool call that never had a signature is marked so that gemini 3 accepts it", () => {
	const messages = [
		{ role: "user", content: "go" },
		{ role: "assistant", content: null, tool_calls: [
			{ id: "a", type: "function", function: { name: "f", arguments: "{}" } },
			{ id: "b", type: "function", function: { name: "g", arguments: "{}" } },
		] },
		{ role: "tool", tool_call_id: "a", content: "1" },
		{ role: "tool", tool_call_id: "b", content: "2" },
	]
	const signatures = (model: string) => (((convert("openai", "gemini", { messages }, model).contents as Doc[])[1]).parts as Doc[]).map((entry) => entry.thoughtSignature)
	// Only the first call of a parallel group carries one.
	assert.deepEqual(signatures("gemini-3-pro-preview"), ["skip_thought_signature_validator", undefined])
	assert.deepEqual(signatures("gemini-2.5-flash"), [undefined, undefined])
})

test("text and images keep their order when they reach an openai channel", () => {
	const image = (data: string) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } })
	const expected = [{ type: "text", text: "Before:" }, image("AAAA"), { type: "text", text: "After:" }, image("BBBB")]
	const claude = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })
	const fromClaude = convert("anthropic", "openai", { messages: [{ role: "user", content: [
		{ type: "text", text: "Before:" }, claude("AAAA"), { type: "text", text: "After:" }, claude("BBBB"),
	] }] })
	assert.deepEqual((fromClaude.messages as Doc[])[0].content, expected)
	const google = (data: string) => ({ inlineData: { mimeType: "image/png", data } })
	const fromGemini = transformRequest({ from: "gemini", to: "openai", model: "m", body: { contents: [{ role: "user", parts: [
		{ text: "Before:" }, google("AAAA"), { text: "After:" }, google("BBBB"),
	] }] } })
	assert.deepEqual((fromGemini.messages as Doc[])[0].content, expected)
})

test("an image returned by a tool is shown to an openai model after the tool result", () => {
	const out = convert("anthropic", "openai", { messages: [
		{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "screenshot", input: {} }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [
			{ type: "text", text: "done" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		] }] },
	] })
	const messages = out.messages as Doc[]
	assert.deepEqual(messages[1], { role: "tool", tool_call_id: "t", content: "done" })
	assert.deepEqual(messages[2], { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] })
})

test("documents and audio are translated instead of silently dropped", () => {
	const pdf = "data:application/pdf;base64,JVBERi0="
	const file = { type: "file", file: { filename: "a.pdf", file_data: pdf } }
	const audio = { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }
	const claude = convert("openai", "anthropic", { messages: [{ role: "user", content: [file, { type: "text", text: "read" }] }] })
	assert.deepEqual(((claude.messages as Doc[])[0].content as Doc[])[0],
		{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, title: "a.pdf" })
	const gemini = convert("openai", "gemini", { messages: [{ role: "user", content: [file, audio] }] })
	assert.deepEqual((gemini.contents as Doc[])[0].parts, [
		{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
		{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
	])
	const fromClaude = convert("anthropic", "openai", { messages: [{ role: "user", content: [
		{ type: "document", title: "a.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } },
		{ type: "document", source: { type: "text", media_type: "text/plain", data: "notes" } },
	] }] })
	assert.deepEqual((fromClaude.messages as Doc[])[0].content, [file, { type: "text", text: "notes" }])
	const fromGemini = transformRequest({ from: "gemini", to: "openai", model: "m", body: { contents: [{ role: "user", parts: [
		{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } }, { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
	] }] } })
	assert.deepEqual((fromGemini.messages as Doc[])[0].content, [audio, { type: "file", file: { filename: "document.pdf", file_data: pdf } }])
})
