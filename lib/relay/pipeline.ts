/**
 * The relay pipeline.
 *
 * Every inference request takes this path, and the order of the steps is the
 * security property rather than an implementation detail:
 *
 *  1. the caller is resolved and the model checked against the key's allowlist
 *  2. rate and concurrency limits are applied before any cost is incurred
 *  3. quota is reserved up front, so a request cannot outrun its balance
 *  4. a channel is elected, with retries across channels and keys
 *  5. the body is translated into the provider's dialect
 *  6. the reservation is settled against measured usage and a ledger row written
 *
 * Reserve-then-settle is what closes GW-001: concurrent requests cannot each
 * observe the same balance and collectively overspend it. Its cost is that
 * every exit path has to release, including the ones nobody plans for - an
 * upstream that returns garbage, or a client that disconnects halfway through
 * a stream (GW-009). Those paths are handled explicitly below; a `finally`
 * alone is not enough, because a stream outlives the function that created it.
 */

import { config } from "../config/env.ts"
import { assertModelAllowed, effectiveDirectives } from "../auth/authenticate.ts"
import type { AuthContext, Identity } from "../auth/authenticate.ts"
import type { KeyDirectives } from "../auth/keys.ts"
import {
	acquireConcurrency,
	chargeTokenBudget,
	enforceRequestLimits,
	enforceSuccessWindow,
	enforceTokenBudget,
	releaseSuccessSlot,
} from "../ratelimit/index.ts"
import { finalizeQuota, preConsumedQuota, releaseQuota, reserveQuota } from "../quota/index.ts"
import { withChannelRetry } from "../routing/retry.ts"
import type { AttemptContext } from "../routing/retry.ts"
import { readCappedText, upstreamFetch } from "../upstream/fetch.ts"
import { recordUsage } from "../usage/index.ts"
import { EMPTY_USAGE, normalizeUsage } from "../usage/measure.ts"
import type { NormalizedUsage } from "../usage/measure.ts"
import { billedModelFor, computeQuota } from "../usage/billing.ts"
import { resolvePricing, usageSemanticFor } from "../pricing/index.ts"
import { buildUpstreamHeaders } from "../http/headers.ts"
import { errorSseChunk, jsonResponse, streamResponse } from "../http/respond.ts"
import { GatewayError, fromStreamEvent, fromUpstream, malformedUpstreamBody, notImplemented, invalidRequest } from "../http/errors.ts"
import { asArray, asNumber, asRecord, asString, sanitizeParsed } from "../util/json.ts"
import { nowMs } from "../util/time.ts"
import {
	anthropicUsageRecord,
	createStreamTranslator,
	dialectFor,
	isResponsesEndpoint,
	providerAuthHeaders,
	searchQueriesFromGemini,
	sseEventStream,
	toolCallsFromResponses,
	transformRequest,
	transformResponse,
	upstreamUrlFor,
} from "../transform/index.ts"
import type { Dialect, Endpoint } from "../transform/index.ts"
import { createClientFramer } from "../transform/framing.ts"
import { assertServiceOpen } from "../site/settings.ts"
import { redactProviderValue, sanitizeProviderError } from "../http/redact.ts"

/**
 * The upstream call, injectable so the pipeline can be exercised without a
 * network and so the local harness can record traffic. Production always uses
 * `upstreamFetch`, which is where SSRF and stream guards live.
 */
export type UpstreamCall = (
	url: string,
	init: RequestInit,
	options: { signal?: AbortSignal | null; headerTimeoutMs?: number; idleTimeoutMs?: number },
) => Promise<Response>

export type RelayInput = {
	req: Request
	auth: AuthContext
	endpoint: Endpoint
	/** The dialect the client spoke, decided by the route. */
	clientDialect: Dialect
	body: Record<string, unknown>
	model: string
	stream: boolean
	/** True when the gateway added include_usage the client did not ask for. */
	usageInjected?: boolean
	affinityHash?: string | null
	/** Overrides for tests and the harness. */
	maxAttempts?: number
	budgetMs?: number
	random?: () => number
	upstream?: UpstreamCall
	recordBuffered?: boolean
}

/**
 * A group override may only be honoured for staff. Groups carry a billing
 * multiplier, so letting an ordinary key name its own group would let it name
 * its own price.
 */
function groupFor(identity: Identity, directives: KeyDirectives): string {
	if (identity.role === "user") return identity.group
	return directives.group || identity.group
}

/**
 * In-flight ceiling derived from the key's rate limit. A key allowed 60
 * requests a minute has no legitimate need for 60 simultaneous connections,
 * and slow upstreams are how a single caller exhausts the pool.
 */
function concurrencyCeiling(identity: Identity): number {
	if (identity.rpmLimit <= 0) return 0
	return Math.max(2, Math.ceil(identity.rpmLimit / 10))
}

/**
 * A cheap upper estimate, used only to size the reservation. It does not have
 * to be accurate - settlement corrects it - but it must not be zero, or a
 * request with no balance would reach the upstream before anyone noticed.
 */
function estimatePromptTokens(body: Record<string, unknown>): number {
	let size = 0
	let images = 0
	try {
		size = JSON.stringify(body, function (this: unknown, _key, value: unknown) {
			if (typeof value !== "string" || !isInlineImage(this, value)) return value
			images++
			return ""
		})?.length ?? 0
	} catch {
		size = 0
	}
	return Math.max(1, Math.ceil(size / 4) + images * IMAGE_TOKENS)
}

/**
 * Providers price an image by its dimensions, about this much for a large one.
 * Counting its base64 as text made one photo look like a million tokens and
 * refused it to accounts that could easily pay for it.
 */
const IMAGE_TOKENS = 1_500

function isInlineImage(holder: unknown, value: string): boolean {
	if (value.startsWith("data:image/")) return true
	const { data, media_type, mimeType, mime_type } = asRecord(holder)
	return data === value && [media_type, mimeType, mime_type].some((type) => asString(type).startsWith("image/"))
}

function estimateCompletionTokens(body: Record<string, unknown>): number {
	const asked =
		asNumber(body.max_tokens) ||
		asNumber(body.max_completion_tokens) ||
		// Responses API and Gemini spell the same ceiling differently.
		asNumber(body.max_output_tokens) ||
		asNumber(asRecord(body.generationConfig).maxOutputTokens)
	// A caller may ask for a very large ceiling it will never reach. Reserving
	// against the request would deny service to a solvent account.
	return Math.min(Math.max(0, asked), 4096)
}

function speaks(channel: { type: string }, dialect: Dialect): boolean {
	try {
		return dialectFor(channel.type) === dialect
	} catch {
		return false
	}
}

function rawUsageOf(dialect: Dialect, parsed: Record<string, unknown>): unknown {
	if (dialect === "gemini") return parsed.usageMetadata
	return dialect === "anthropic" ? anthropicUsageRecord(parsed.usage) : parsed.usage
}

/**
 * Adds what the provider charges per call on top of tokens. Anthropic counts
 * its searches in usage; the others leave them to be found in the reply.
 */
function withToolCalls(usage: NormalizedUsage, endpoint: Endpoint, calls: Record<string, number> = {}): NormalizedUsage {
	const toolCalls = { ...usage.toolCalls, ...calls }
	// The endpoint is one search per request, whatever its reply looks like.
	if (endpoint === "search") toolCalls.web_search ??= 1
	return { ...usage, toolCalls }
}

function toolCallsIn(wire: Dialect, endpoint: Endpoint, parsed: Record<string, unknown>): Record<string, number> {
	if (isResponsesEndpoint(endpoint)) return toolCallsFromResponses(parsed.output)
	const queries = wire === "gemini" ? new Set(searchQueriesFromGemini(parsed)).size : 0
	return queries > 0 ? { google_search: queries } : {}
}

/** Fields of a delta that are protocol rather than generated text. */
const NOT_GENERATED = new Set(["type", "role", "id", "name", "signature", "stop_reason", "stop_sequence"])

function measure(value: unknown, key = ""): number {
	if (typeof value === "string") return NOT_GENERATED.has(key) ? 0 : value.length
	if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + measure(item, key), 0)
	if (!value || typeof value !== "object") return 0
	return Object.entries(value).reduce((sum, [name, item]) => sum + measure(item, name), 0)
}

/** Characters of generated text in one streamed chunk, whatever its dialect. */
function generatedLength(chunk: Record<string, unknown>): number {
	return asArray(chunk.choices).reduce((sum: number, choice) =>
		sum + measure(asRecord(choice).delta) + asString(asRecord(choice).text).length, measure(chunk.delta))
}

/** The same for a buffered completion. Attachments in the reply are not text. */
function repliedLength(parsed: Record<string, unknown>): number {
	return asArray(parsed.choices).reduce((sum: number, choice) => {
		const { content, reasoning_content, tool_calls } = asRecord(asRecord(choice).message)
		return sum + asString(content).length + asString(reasoning_content).length + measure(tool_calls) +
			asString(asRecord(choice).text).length
	}, 0)
}

/**
 * Not every compatible provider reports usage. Left at zero, its answers are
 * free, so they are charged for by their length, as abandoned streams are.
 */
function orEstimate(usage: NormalizedUsage, endpoint: Endpoint, promptEstimate: number, generated: number): NormalizedUsage {
	if (endpoint !== "chat" && endpoint !== "completions") return usage
	if (usage.promptTokens > 0 || usage.completionTokens > 0 || generated === 0) return usage
	return { ...usage, promptTokens: promptEstimate, completionTokens: Math.ceil(generated / 4) }
}

/**
 * Some providers accept a request and then report its failure with HTTP 200.
 * A Responses object names its own failure in the same field and is a reply.
 */
function errorInReply(endpoint: Endpoint, parsed: Record<string, unknown>, secret: string, channelId: string): GatewayError | null {
	if (!parsed.error || parsed.choices !== undefined || isResponsesEndpoint(endpoint)) return null
	return fromStreamEvent({ error: redactProviderValue(parsed.error, secret) }, channelId)
}

const MAX_MODEL_NAME = 256

export async function relay(input: RelayInput): Promise<Response> {
	const { auth, body, model, stream, endpoint, clientDialect } = input
	const identity = auth.identity
	// It ends up in cache keys, the usage log and the monthly totals.
	if (model.length > MAX_MODEL_NAME) throw invalidRequest(`the model name is longer than ${MAX_MODEL_NAME} characters`, "model")
	const requestId = auth.requestId
	const startedAt = auth.startedAt || nowMs()
	const call = input.upstream ?? upstreamFetch

	assertModelAllowed(identity, model)
	await assertServiceOpen(identity.role)

	const directives = effectiveDirectives(auth)
	const group = groupFor(identity, directives)

	await enforceRequestLimits(identity, auth.ipHash)
	await enforceSuccessWindow(identity, requestId)

	const lease = await acquireConcurrency("user", identity.userId, concurrencyCeiling(identity))
		.catch(async (error: unknown) => {
			await releaseSuccessSlot(identity, requestId)
			throw error
		})
	let leaseReleased = false
	const releaseLease = async (): Promise<void> => {
		if (leaseReleased) return
		leaseReleased = true
		await lease.release().catch(() => {})
	}

	// GW-013: price and report the model the client asked for, never the one
	// the channel happened to map it to.
	const billedModel = billedModelFor(model, model)
	const semantic = usageSemanticFor(billedModel)

	let reserved = false

	try {
		const { pricing, groupRatio } = await resolvePricing(billedModel, group)

		const promptEstimate = estimatePromptTokens(body)
		await enforceTokenBudget(identity, promptEstimate)

		const estimatedQuota = computeQuota(
			{
				...EMPTY_USAGE,
				promptTokens: promptEstimate,
				completionTokens: estimateCompletionTokens(body),
			},
			pricing,
			groupRatio,
			billedModel,
		).quota

		await reserveQuota(identity, requestId, Math.max(preConsumedQuota(), estimatedQuota))
		reserved = true

		/** Settles the reservation and writes the ledger row exactly once. */
		let settled = false
		const settle = async (args: {
			usage: NormalizedUsage
			channelId: string
			mappedModel: string
			attempts: number
			httpStatus: number
			status: "success" | "error" | "aborted"
			errorCode?: string
			firstByteMs?: number
		}): Promise<void> => {
			if (settled) return
			settled = true
			const quota = computeQuota(args.usage, pricing, groupRatio, billedModel).quota

			// Once billable work exists, a settlement fault must retain the hold,
			// not fall through to the pre-upstream refund path.
			reserved = false
			let settlementError: unknown
			try { await finalizeQuota(identity, requestId, quota) } catch (error) { settlementError = error }
			// Output tokens were not known when the budget was checked.
			await chargeTokenBudget(identity, args.usage.completionTokens).catch(() => {})
			await recordUsage(
				{
					requestId,
					userId: identity.userId,
					tokenId: identity.tokenId,
					channelId: args.channelId,
					group,
					model,
					mappedModel: args.mappedModel,
					billedModel,
					endpoint,
					dialect: clientDialect,
					stream,
					usage: args.usage,
					quota,
					elapsedMs: nowMs() - startedAt,
					firstByteMs: args.firstByteMs,
					retries: Math.max(0, args.attempts - 1),
					status: args.status,
					errorCode: args.errorCode,
					httpStatus: args.httpStatus,
					ipHash: auth.ipHash,
				},
				{ buffered: input.recordBuffered ?? true },
			).catch(() => {})
			if (args.status === "error") await releaseSuccessSlot(identity, requestId)
			await releaseLease()
			if (settlementError) throw settlementError
		}

		const ceiling = config.retryTimes + 1
		const requestedAttempts =
			typeof directives.retry === "number" ? directives.retry + 1 : ceiling

		const outcome = await withChannelRetry(
			{
				group,
				model,
				affinityHash: input.affinityHash ?? null,
				signal: input.req.signal,
				// A directive may lower the retry ceiling but never raise it.
				maxAttempts: input.maxAttempts ?? Math.max(1, Math.min(ceiling, requestedAttempts)),
				budgetMs: input.budgetMs,
				random: input.random,
				// Only chat is translated between dialects. Everything else needs a
				// channel that speaks the client's own, so other channels are skipped
				// at election instead of failing (and being penalised by the breaker)
				// after the fact.
				accept: endpoint === "chat" ? undefined : (channel) => speaks(channel, clientDialect),
			},
			async (context: AttemptContext) => {
				const wire = dialectFor(context.channel.type)
				// Non-chat bodies have no translation into another dialect; sending
				// one anyway would be a confusing upstream 400.
				if (endpoint !== "chat" && wire !== clientDialect) {
					throw notImplemented(`this endpoint needs a channel that speaks the ${clientDialect} dialect, not ${context.channel.type}`)
				}
				const upstreamBody = transformRequest({
					from: clientDialect,
					to: wire,
					body,
					model: context.model.mapped,
					endpoint,
					stream,
				})

				const url = upstreamUrlFor(context.channel, {
					endpoint,
					model: context.model.mapped,
					stream,
				})

				// The credential comes from the elected channel. The client's own
				// Authorization header is never forwarded.
				const headers = buildUpstreamHeaders({
					clientHeaders: input.req.headers,
					authHeaders: providerAuthHeaders(context.channel.type, context.key.secret),
					channelHeaders: context.channel.headers,
					contentType: "application/json",
				})
				if (stream) headers.set("accept", "text/event-stream")

				const response = await call(
					url,
					{ method: "POST", headers, body: JSON.stringify(upstreamBody) },
					{
						signal: input.req.signal,
						headerTimeoutMs: Math.max(1_000, Math.min(config.upstreamHeaderTimeoutMs, context.remainingMs)),
						idleTimeoutMs: config.streamingIdleTimeoutMs,
					},
				)

				if (!response.ok) {
					// Read the body before discarding it: the provider's message is
					// the only thing that makes an upstream failure diagnosable.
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

		const { response, wire, mappedModel, secret } = outcome.value
		const firstByteMs = nowMs() - startedAt

		// A provider that does not stream this model answers with plain JSON. Read
		// as events it would come to nothing: an empty reply, and an unpaid one.
		const plainReply = /^application\/json\b/i.test(response.headers.get("content-type") ?? "")
		if (!stream || plainReply) {
			const text = await readCappedText(response)
			let parsed: Record<string, unknown>
			const limits = { flatNumbers: endpoint === "embeddings" || endpoint === "embeddings.batch" }
			try {
				// GW-017: strip inherited keys before anything reads the object.
				parsed = sanitizeParsed(asRecord(JSON.parse(text)), limits)
			} catch {
				await releaseQuota(identity, requestId).catch(() => {})
				reserved = false
				await releaseLease()
				throw malformedUpstreamBody()
			}
			const failure = errorInReply(endpoint, parsed, secret, outcome.channelId)
			if (failure) throw failure

			const usage = withToolCalls(
				orEstimate(normalizeUsage(rawUsageOf(wire, parsed), semantic), endpoint, promptEstimate, repliedLength(parsed)),
				endpoint,
				toolCallsIn(wire, endpoint, parsed),
			)
			const clientBody = transformResponse({
				from: wire,
				to: clientDialect,
				body: parsed,
				requestedModel: model,
				limits,
			})

			await settle({
				usage,
				channelId: outcome.channelId,
				mappedModel,
				attempts: outcome.attempts,
				httpStatus: 200,
				status: "success",
				firstByteMs,
			})
			reserved = false

			return jsonResponse(redactProviderValue(clientBody, secret, limits), { requestId })
		}

		// --- streaming -----------------------------------------------------
		if (!response.body) {
			await releaseQuota(identity, requestId).catch(() => {})
			reserved = false
			await releaseLease()
			throw malformedUpstreamBody("upstream returned no body for a streamed request")
		}

		const responsesStream = isResponsesEndpoint(endpoint) && wire === "openai" && clientDialect === "openai"
		const native = wire === clientDialect && wire !== "openai"
		const translator = createStreamTranslator({
			from: wire,
			model,
			id: requestId,
			suppressUsageFrame: input.usageInjected === true,
			responses: responsesStream,
			native,
		})
		const framer = createClientFramer(clientDialect, {
			model,
			id: requestId,
			responses: responsesStream,
			native,
			// An OpenAI channel sends this frame itself; the others have no such
			// thing, so a client that asked for it is given one here.
			usageFrame: wire !== "openai" && asRecord(body.stream_options).include_usage === true && input.usageInjected !== true,
		})
		// Pictures travel inside a single event, and are far longer than any line
		// of text. They may be as large as they may be in a request.
		const media = responsesStream || wire === "gemini" || endpoint === "images.generations"
		const reader = sseEventStream(response.body, media
			? { maxLineBytes: Math.max(config.maxSseLineBytes, config.maxRequestBodyBytes) } : {}).getReader()
		const encoder = new TextEncoder()

		// From here the reservation is owned by the stream. Nothing after this
		// point may release it, because the function is about to return.
		reserved = false
		let finished = false
		let cancelled = false
		let generated = 0
		const streamedUsage = (): NormalizedUsage => withToolCalls(
			normalizeUsage(translator.rawUsage?.() ?? translator.usage(), semantic),
			endpoint,
			translator.toolCalls?.(),
		)
		// OpenAI and Anthropic count output only at the very end, so a client that
		// hangs up just before it leaves nothing to bill. Estimate what it took.
		const abandonedUsage = (): NormalizedUsage => {
			const usage = streamedUsage()
			if (usage.completionTokens > 0 || generated === 0) return usage
			return {
				...usage,
				promptTokens: usage.promptTokens || promptEstimate,
				completionTokens: Math.ceil(generated / 4),
			}
		}

		const finishStream = async (
			controller: ReadableStreamDefaultController<Uint8Array>,
			status: "success" | "error" | "aborted",
			errorCode?: string,
		): Promise<void> => {
			if (finished) return
			finished = true
			void reader.cancel().catch(() => {})
			const usage = status === "aborted" ? abandonedUsage()
				: status === "success" ? orEstimate(streamedUsage(), endpoint, promptEstimate, generated) : streamedUsage()
			const tail = framer.finish(translator.usage())
			if (!cancelled && tail !== "") controller.enqueue(encoder.encode(tail))
			await settle({
				usage,
				channelId: outcome.channelId,
				mappedModel,
				attempts: outcome.attempts,
				httpStatus: 200,
				status,
				errorCode,
				firstByteMs,
			})
			if (!cancelled) controller.close()
		}

		const out = new ReadableStream<Uint8Array>({
			start(controller) {
				const head = framer.start()
				if (head !== "") controller.enqueue(encoder.encode(head))
			},

			async pull(controller) {
				// A pull that resolves without enqueuing is never called again,
				// so keep reading until there is something to hand back.
				while (!finished) {
					let result: Awaited<ReturnType<typeof reader.read>>
					try {
						result = await reader.read()
					} catch (error) {
						if (finished) return
						const gatewayError = GatewayError.from(error)
						if (gatewayError.status === 499) {
							await finishStream(controller, "aborted")
							return
						}
						controller.enqueue(encoder.encode(errorSseChunk(gatewayError, clientDialect)))
						await finishStream(controller, "error", gatewayError.code)
						return
					}
					if (finished) return

					if (result.done) {
						await finishStream(controller, "success")
						return
					}

					let payload = ""
					let failure: GatewayError | null = null
					try {
						const event = { ...result.value }
						try {
							event.data = JSON.stringify(redactProviderValue(JSON.parse(event.data), secret))
						} catch {
							// [DONE], comments and non-JSON sentinels are not JSON.
						}
						for (const chunk of translator.handle(event)) {
							// Responses API errors are typed events and are forwarded.
							failure = responsesStream ? null : fromStreamEvent(chunk, outcome.channelId)
							if (failure) break
							generated += generatedLength(chunk)
							payload += framer.chunk(chunk)
						}
					} catch (error) {
						const gatewayError = GatewayError.from(error)
						controller.enqueue(encoder.encode(errorSseChunk(gatewayError, clientDialect)))
						await finishStream(controller, "error", gatewayError.code)
						return
					}

					// A provider that fails halfway says so in the stream. Unless it
					// is passed on, the client takes a truncated answer as complete.
					if (failure) payload += errorSseChunk(failure, clientDialect)
					if (payload !== "") {
						controller.enqueue(encoder.encode(payload))
					}
					if (failure) {
						await finishStream(controller, "error", failure.code)
						return
					}
					// OpenAI's finish_reason precedes its usage-only frame.
					// Only [DONE]/EOF terminates that wire format.
					if ((wire === "openai" && result.value.data.trim() === "[DONE]") ||
						((wire !== "openai" || responsesStream) && translator.done())) {
						await finishStream(controller, "success")
						return
					}
					if (payload !== "") return
				}
			},

			// The client hung up. Settle for what was actually consumed rather
			// than letting the reservation expire silently (GW-009).
			async cancel() {
				cancelled = true
				finished = true
				void reader.cancel().catch(() => {})
				await settle({
					usage: abandonedUsage(),
					channelId: outcome.channelId,
					mappedModel,
					attempts: outcome.attempts,
					httpStatus: 200,
					status: "aborted",
				})
			},
		})

		return streamResponse(out, { requestId })
	} catch (error) {
		if (reserved) await releaseQuota(identity, requestId).catch(() => {})
		const gatewayError = GatewayError.from(error)
		// A failed request still gets a row: an error nobody can see is an error
		// nobody fixes.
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
				dialect: clientDialect,
				stream,
				quota: 0,
				elapsedMs: nowMs() - startedAt,
				status: gatewayError.status === 499 ? "aborted" : "error",
				errorCode: gatewayError.code,
				httpStatus: gatewayError.status,
				ipHash: auth.ipHash,
			},
			{ buffered: input.recordBuffered ?? true },
		).catch(() => {})
		await releaseSuccessSlot(identity, requestId)
		await releaseLease()
		throw gatewayError
	}
}
