/**
 * Byte-faithful relay for endpoints that are not JSON in and JSON out.
 *
 * Transcription and image editing arrive as multipart with a file part;
 * speech synthesis returns audio bytes. Re-encoding either through a JSON
 * transform would corrupt them, and rebuilding a multipart body means
 * inventing a boundary and hoping every provider parses it the same way.
 * So the bytes are forwarded exactly as received, except for the value of the
 * model field when the channel knows the model by another name.
 *
 * Everything that protects the gateway still applies. The only thing that
 * changes is that the payload is opaque, which has one real consequence:
 * usage often is not reported, so these requests are billed from the
 * model's per-call price plus an input-size estimate rather than from a
 * token count the provider never sent.
 */

import { config } from "../config/env.ts"
import { assertModelAllowed, authenticate, effectiveDirectives } from "../auth/authenticate.ts"
import type { AuthContext } from "../auth/authenticate.ts"
import {
	acquireConcurrency,
	chargeTokenBudget,
	enforceRequestLimits,
	enforceSuccessWindow,
	releaseSuccessSlot,
} from "../ratelimit/index.ts"
import { finalizeQuota, preConsumedQuota, releaseQuota, reserveQuota } from "../quota/index.ts"
import { withChannelRetry } from "../routing/retry.ts"
import type { AttemptContext } from "../routing/retry.ts"
import { readCappedText, upstreamFetch } from "../upstream/fetch.ts"
import { recordUsage } from "../usage/index.ts"
import { EMPTY_USAGE, normalizeUsage } from "../usage/measure.ts"
import { billedModelFor, computeQuota } from "../usage/billing.ts"
import { resolvePricing, usageSemanticFor } from "../pricing/index.ts"
import { buildUpstreamHeaders, filterDownstreamHeaders } from "../http/headers.ts"
import { errorResponse, withGatewayHeaders } from "../http/respond.ts"
import { GatewayError, fromUpstream, invalidRequest } from "../http/errors.ts"
import { asRecord, asString, safeJsonParse } from "../util/json.ts"
import { readLimitedBytes } from "../util/json.ts"
export { readLimitedBytes } from "../util/json.ts"
import { nowMs } from "../util/time.ts"
import { createSseParser, dialectFor, parseSseData, providerAuthHeaders, upstreamUrlFor } from "../transform/index.ts"
import type { Endpoint } from "../transform/index.ts"
import { redactProviderValue, sanitizeProviderError } from "../http/redact.ts"
import { assertServiceOpen } from "../site/settings.ts"

export type PassthroughUpstream = (
	url: string,
	init: RequestInit,
	options: {
		signal?: AbortSignal | null
		headerTimeoutMs?: number
		idleTimeoutMs?: number
		maxBytes?: number
	},
) => Promise<Response>

export type PassthroughInput = {
	req: Request
	auth: AuthContext
	endpoint: Endpoint
	model: string
	bodyBytes: Uint8Array
	contentType: string
	maxAttempts?: number
	upstream?: PassthroughUpstream
	recordBuffered?: boolean
}

/**
 * Pulls the model out of a multipart body without rebuilding it.
 *
 * The answer decides what the caller may use and what it costs, while the
 * provider reads the original with a parser of its own. So a form that could
 * be read two ways - unreadable here, or naming two models - is refused
 * rather than guessed at.
 */
async function modelFromMultipart(
	bytes: Uint8Array,
	contentType: string,
	fallback?: string,
): Promise<string> {
	// OpenAI takes image edits as JSON as well.
	if (!/^multipart\/form-data/i.test(contentType)) return modelFromJson(bytes, fallback)
	let form: FormData
	try {
		form = await new Response(bytes as unknown as BodyInit, {
			headers: { "content-type": contentType },
		}).formData()
	} catch {
		throw invalidRequest("the multipart form could not be read")
	}
	const values = form.getAll("model")
	if (values.length > 1) throw invalidRequest("the model field may appear only once", "model")
	if (typeof values[0] === "string" && values[0] !== "") return values[0]
	if (fallback) return fallback
	throw invalidRequest("the model field is required", "model")
}

function modelFromJson(bytes: Uint8Array, fallback?: string): string {
	const text = new TextDecoder().decode(bytes)
	if (text.trim() !== "") {
		const parsed = asRecord(safeJsonParse<unknown>(text))
		const model = asString(parsed.model)
		if (model !== "") return model
	}
	if (fallback) return fallback
	throw invalidRequest("the model field is required", "model")
}

/**
 * The upload with the model renamed to what the channel calls it.
 *
 * In a multipart body only the bytes of that one value are replaced. The
 * delimiter cannot occur inside a file, so looking for the field between
 * delimiters cannot mistake file contents for it.
 */
function renameModel(bytes: Uint8Array, contentType: string, model: string): Uint8Array {
	const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	if (!/^multipart\/form-data/i.test(contentType)) {
		const parsed = asRecord(safeJsonParse<unknown>(source.toString("utf8")))
		return Buffer.from(JSON.stringify({ ...parsed, model }))
	}
	const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
	if (!boundary) return bytes
	const delimiter = `--${boundary[1] ?? boundary[2]}`
	for (let at = source.indexOf(delimiter); at !== -1; at = source.indexOf(delimiter, at + 1)) {
		const start = source.indexOf("\r\n\r\n", at)
		if (start === -1) break
		const headers = source.toString("latin1", at, start)
		if (!/^content-disposition:[^\r\n]*;\s*name="?model"?\s*(?:;|$)/im.test(headers)) continue
		const end = source.indexOf(`\r\n${delimiter}`, start + 4)
		if (end === -1) break
		return Buffer.concat([source.subarray(0, start + 4), Buffer.from(model), source.subarray(end)])
	}
	return bytes
}

/**
 * Reads the token counts out of an event stream that is passed on untouched.
 * Streamed image edits and transcriptions name them in their last event; an
 * edit's output tokens are nearly all of its price.
 */
function streamedUsageReader(found: (usage: unknown) => void): (chunk?: Uint8Array) => void {
	const decoder = new TextDecoder()
	let parser: ReturnType<typeof createSseParser> | null = createSseParser({ maxLineBytes: config.maxUpstreamResponseBytes })
	return (chunk) => {
		if (!parser) return
		try {
			const events = chunk ? parser.push(decoder.decode(chunk, { stream: true })) : parser.flush()
			for (const event of events) {
				if (event.data.includes('"usage"')) found(asRecord(parseSseData(event.data)).usage)
			}
		} catch {
			// The client still gets its stream; the estimate stands.
			parser = null
		}
	}
}

function speaksOpenai(channel: { type: string }): boolean {
	try {
		return dialectFor(channel.type) === "openai"
	} catch {
		return false
	}
}

export async function relayPassthrough(input: PassthroughInput): Promise<Response> {
	const { auth, req, endpoint, model } = input
	const identity = auth.identity
	const requestId = auth.requestId
	const startedAt = auth.startedAt || nowMs()
	const call = input.upstream ?? upstreamFetch

	assertModelAllowed(identity, model)
	await assertServiceOpen(identity.role)

	const directives = effectiveDirectives(auth)
	const group = identity.role === "user" ? identity.group : directives.group || identity.group

	await enforceRequestLimits(identity, auth.ipHash)
	await enforceSuccessWindow(identity, requestId)

	const lease = await acquireConcurrency(
		"user",
		identity.userId,
		identity.rpmLimit > 0 ? Math.max(2, Math.ceil(identity.rpmLimit / 10)) : 0,
	).catch(async (error: unknown) => {
		await releaseSuccessSlot(identity, requestId)
		throw error
	})
	let leaseReleased = false
	const releaseLease = async (): Promise<void> => {
		if (leaseReleased) return
		leaseReleased = true
		await lease.release().catch(() => {})
	}

	const billedModel = billedModelFor(model, model)
	const semantic = usageSemanticFor(billedModel)
	// Audio and image payloads carry no token count, so size stands in for one.
	const inputEstimate = Math.max(1, Math.ceil(input.bodyBytes.byteLength / 4))
	let reserved = false

	/** Undoes the reservation, records the failure and returns the error to raise. */
	const fail = async (error: unknown): Promise<GatewayError> => {
		if (reserved) await releaseQuota(identity, requestId).catch(() => {})
		const gatewayError = GatewayError.from(error)
		await recordUsage(
			{
				requestId,
				userId: identity.userId,
				tokenId: identity.tokenId,
				channelId: gatewayError.channelId ?? "",
				group,
				model,
				mappedModel: model,
				billedModel,
				endpoint,
				dialect: "openai",
				stream: false,
				quota: 0,
				elapsedMs: nowMs() - startedAt,
				status: "error",
				errorCode: gatewayError.code,
				httpStatus: gatewayError.status,
				ipHash: auth.ipHash,
			},
			{ buffered: input.recordBuffered ?? true },
		).catch(() => {})
		await releaseSuccessSlot(identity, requestId)
		await releaseLease()
		return gatewayError
	}

	try {
		const { pricing, groupRatio } = await resolvePricing(billedModel, group)
		const estimated = computeQuota(
			{ ...EMPTY_USAGE, promptTokens: Math.min(inputEstimate, 8192) },
			pricing,
			groupRatio,
			billedModel,
		).quota
		await reserveQuota(identity, requestId, Math.max(preConsumedQuota(), estimated))
		reserved = true

		const outcome = await withChannelRetry(
			{
				group,
				model,
				signal: req.signal,
				maxAttempts: input.maxAttempts ?? config.retryTimes + 1,
				// These bodies are never translated, so other channels cannot take them.
				accept: speaksOpenai,
			},
			async (context: AttemptContext) => {
				const wire = dialectFor(context.channel.type)
				const url = upstreamUrlFor(context.channel, {
					endpoint,
					model: context.model.mapped,
					stream: false,
				})
				const headers = buildUpstreamHeaders({
					clientHeaders: req.headers,
					authHeaders: providerAuthHeaders(context.channel.type, context.key.secret),
					channelHeaders: context.channel.headers,
					// Verbatim: a multipart type carries the boundary with it.
					contentType: input.contentType,
				})

				const body = context.model.mapped === model
					? input.bodyBytes
					: renameModel(input.bodyBytes, input.contentType, context.model.mapped)
				const response = await call(
					url,
					{ method: "POST", headers, body: body as unknown as BodyInit },
					{
						signal: req.signal,
						headerTimeoutMs: Math.max(
							1_000,
							Math.min(config.upstreamHeaderTimeoutMs, context.remainingMs),
						),
						idleTimeoutMs: config.streamingIdleTimeoutMs,
						maxBytes: config.maxUpstreamResponseBytes,
					},
				)

				if (!response.ok) {
					const detail = await readCappedText(response).catch(() => "")
					throw fromUpstream(
						response.status,
						sanitizeProviderError(detail, context.key.secret),
						context.channel._id,
						response.headers.get("retry-after"),
					)
				}
				return { response, wire, mappedModel: context.model.mapped, secret: context.key.secret }
			},
		)

		const { response, mappedModel, secret } = outcome.value
		const downstream = withGatewayHeaders(filterDownstreamHeaders(response.headers), requestId)
		downstream.set("x-request-id", requestId)

		const contentType = response.headers.get("content-type") ?? ""
		const isJson = contentType.includes("json")

		// A JSON reply may carry real usage; audio bytes never will.
		let usage = { ...EMPTY_USAGE, promptTokens: Math.min(inputEstimate, 8192) }
		const report = (raw: unknown): void => {
			const reported = normalizeUsage(raw, semantic)
			if (reported.promptTokens > 0 || reported.completionTokens > 0) usage = reported
		}

		let settled = false
		const settle = async (status: "success" | "aborted"): Promise<void> => {
			if (settled) return
			settled = true
			const quota = computeQuota(usage, pricing, groupRatio, billedModel).quota
			reserved = false
			await finalizeQuota(identity, requestId, quota)
			await chargeTokenBudget(identity, usage.completionTokens).catch(() => {})
			await recordUsage(
				{
					requestId,
					userId: identity.userId,
					tokenId: identity.tokenId,
					channelId: outcome.channelId,
					group,
					model,
					mappedModel,
					billedModel,
					endpoint,
					dialect: "openai",
					stream: false,
					usage,
					quota,
					elapsedMs: nowMs() - startedAt,
					retries: Math.max(0, outcome.attempts - 1),
					status,
					httpStatus: 200,
					ipHash: auth.ipHash,
				},
				{ buffered: input.recordBuffered ?? true },
			).catch(() => {})
			await releaseLease()
		}

		if (!isJson && response.body) {
			// Speech is played as it is produced, so it is handed on as it
			// arrives. The slot and the reservation are held until it ends.
			const reader = response.body.getReader()
			const meter = contentType.includes("event-stream") ? streamedUsageReader(report) : null
			// Hanging up also ends the read that is waiting, so pull() still wakes
			// once more. The request is settled by then and the stream is gone.
			let hungUp = false
			const audio = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { done, value } = await reader.read()
						meter?.(value)
						if (!done) {
							controller.enqueue(value)
							return
						}
						await settle("success")
						if (!hungUp) controller.close()
					} catch (error) {
						if (hungUp) return
						const cause = GatewayError.from(error)
						if (cause.status === 499) await settle("aborted").catch(fail)
						else await fail(cause)
						controller.error(cause)
					}
				},
				async cancel() {
					hungUp = true
					void reader.cancel().catch(() => {})
					await settle("aborted").catch(fail)
				},
			})
			return new Response(audio, { status: 200, headers: downstream })
		}

		let payload = await readCappedText(response)
		if (isJson) {
			try {
				const parsed = redactProviderValue(asRecord(safeJsonParse(payload, { maxBytes: config.maxUpstreamResponseBytes })), secret)
				payload = JSON.stringify(parsed)
				report(parsed.usage)
			} catch {
				// Do not forward a malformed "JSON" body verbatim with a key echo.
				payload = JSON.stringify({ error: "upstream returned invalid JSON" })
			}
		}
		await settle("success")

		return new Response(payload, { status: 200, headers: downstream })
	} catch (error) {
		throw await fail(error)
	}
}

export type PassthroughRouteOptions = {
	endpoint: Endpoint
	/** True when the client sends multipart/form-data with a file part. */
	multipart?: boolean
	defaultModel?: string
}

export async function handlePassthroughRequest(
	req: Request,
	options: PassthroughRouteOptions,
): Promise<Response> {
	let requestId = ""
	try {
		const auth = await authenticate(req)
		requestId = auth.requestId

		const contentType = req.headers.get("content-type") ?? "application/octet-stream"
		const bytes = await readLimitedBytes(req.body, config.maxRequestBodyBytes)
		const model = options.multipart
			? await modelFromMultipart(bytes, contentType, options.defaultModel)
			: modelFromJson(bytes, options.defaultModel)

		return await relayPassthrough({
			req,
			auth,
			endpoint: options.endpoint,
			model,
			bodyBytes: bytes,
			contentType,
		})
	} catch (error) {
		return errorResponse(error, "openai", { requestId })
	}
}
