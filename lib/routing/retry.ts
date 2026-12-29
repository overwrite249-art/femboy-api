/**
 * Retry across channels.
 *
 * Retrying is how a gateway hides a single bad upstream, and also how it turns
 * one client request into a stampede against every provider it knows (GW-014).
 * Three things keep that in check: a hard attempt count, a wall-clock budget
 * shared by all attempts, and a classification step that refuses to retry
 * anything the retry cannot possibly fix.
 *
 * The last point is the subtle one. The published retry matrix describes
 * *upstream* HTTP statuses. Gateway-side failures carry their own status in
 * the same field, and several of them - 402 for exhausted quota, 403 for a
 * model the key may not use - sit inside bands the matrix calls retryable.
 * Running them through it would replay a request the user cannot pay for
 * against every remaining channel. So the matrix is only consulted when the
 * error actually came from an upstream.
 */

import { config } from "../config/env.ts"
import type { ChannelDoc } from "../db/types.ts"
import { ErrorCode, GatewayError, isRetryableStatus } from "../http/errors.ts"
import { backoffDelayMs, Deadline, sleep } from "../util/time.ts"
import { recordChannelOutcome } from "./health.ts"
import { hasUntriedKey, markKeyFailure, markKeyUsed, pickChannelKey } from "./keys.ts"
import type { SelectedKey } from "./keys.ts"
import { selectChannel } from "./index.ts"
import type { ResolvedModel } from "./mapping.ts"

export type AttemptContext = {
	/** Zero-based. */
	attempt: number
	channel: ChannelDoc
	model: ResolvedModel
	key: SelectedKey
	/** Time left for the whole request, across all attempts. */
	remainingMs: number
}

export type RelayOutcome<T> = {
	value: T
	/** Number of attempts made, including the successful one. */
	attempts: number
	channelId: string
	model: ResolvedModel
}

export type RetryRequest = {
	group: string
	model: string
	affinityHash?: string | null
	signal?: AbortSignal | null
	/** Overrides for tests. */
	maxAttempts?: number
	budgetMs?: number
	random?: () => number
	accept?: (channel: ChannelDoc) => boolean
}

/**
 * Whether another channel could plausibly do better.
 *
 * Errors with no upstream status originated here, so only an explicit
 * `retryable` flag makes them eligible.
 */
export function shouldRetryError(error: GatewayError): boolean {
	// A truncated or unparseable body is not transient; the same request will
	// produce the same garbage.
	if (error.code === ErrorCode.MALFORMED_UPSTREAM_BODY) return false
	// The client hung up. There is nobody left to answer.
	if (error.status === 499) return false
	if (typeof error.upstreamStatus === "number") return isRetryableStatus(error.upstreamStatus)
	return error.retryable === true
}

/** Statuses with which a provider refuses the request rather than fails it. */
const REQUEST_FAULTS = new Set([400, 404, 413, 422])

/** Statuses that condemn the credential rather than the provider behind it. */
const KEY_FAULTS = new Set([401, 402, 403, 429])

/**
 * Whether a failure says anything about the channel's health.
 *
 * A bad parameter, an unknown model or an oversized body fails on every
 * channel alike. Counting those would let one caller with a malformed request
 * open the breaker, and disable the channel, for everybody else.
 */
function isChannelFault(failure: GatewayError): boolean {
	if (failure.status === 499 || failure.code === ErrorCode.INVALID_REQUEST) return false
	return !REQUEST_FAULTS.has(failure.upstreamStatus ?? 0)
}

/**
 * The caller's view of an address the SSRF guard refused.
 *
 * The guard's own message names the host, which is routing topology, and its
 * 403 reads as the caller lacking permission. The refusal stands; only this
 * channel is unusable, so the next one is tried.
 */
function attemptError(error: unknown): GatewayError {
	const failure = GatewayError.from(error)
	if (failure.code !== ErrorCode.SSRF_BLOCKED) return failure
	return new GatewayError({
		code: ErrorCode.SSRF_BLOCKED,
		status: 502,
		message: "the upstream provider address could not be used",
		retryable: true,
		cause: error,
	})
}

/**
 * Runs `attempt` against successive channels until one succeeds.
 *
 * A channel that fails is excluded from later attempts, and its failure is
 * recorded so the breaker can take it out of rotation for everyone else. If
 * only its key was at fault, it stays eligible while it has another.
 */
export async function withChannelRetry<T>(
	request: RetryRequest,
	attempt: (context: AttemptContext) => Promise<T>,
): Promise<RelayOutcome<T>> {
	const maxAttempts = Math.max(1, request.maxAttempts ?? config.retryTimes + 1)
	const deadline = new Deadline(request.budgetMs ?? config.retryBudgetMs)
	const triedChannels: string[] = []
	const triedKeys: string[] = []
	let lastError: GatewayError | null = null

	for (let i = 0; i < maxAttempts; i++) {
		if (request.signal?.aborted) {
			throw GatewayError.from(new DOMException("Aborted", "AbortError"))
		}
		// Out of time. Surface why the last attempt failed rather than a bare
		// timeout, which would hide the actual upstream problem.
		if (deadline.expired && lastError) throw lastError

		// Selection failures are terminal: no channel is available now, and
		// trying again in a few milliseconds will not change that. After a real
		// attempt has failed, though, "no other channel" is not the story - the
		// caller needs the upstream error that actually ended the request.
		let selection: Awaited<ReturnType<typeof selectChannel>>
		try {
			selection = await selectChannel({
				group: request.group,
				model: request.model,
				attempt: i,
				affinityHash: request.affinityHash,
				excludeChannelIds: triedChannels,
				random: request.random,
				accept: request.accept,
			})
		} catch (error) {
			if (lastError) throw lastError
			throw error
		}

		const channelId = selection.channel._id
		let key: SelectedKey
		try {
			key = await pickChannelKey(channelId, triedKeys)
		} catch (error) {
			// A channel with no usable credentials is a configuration problem,
			// not an upstream one, but other channels may still work.
			lastError = GatewayError.from(error)
			triedChannels.push(channelId)
			continue
		}

		try {
			const value = await attempt({
				attempt: i,
				channel: selection.channel,
				model: selection.model,
				key,
				remainingMs: deadline.remainingMs,
			})
			await recordChannelOutcome(channelId, true)
			await markKeyUsed(key.keyId)
			return { value, attempts: i + 1, channelId, model: selection.model }
		} catch (error) {
			const failure = attemptError(error)
			lastError = failure

			if (isChannelFault(failure)) {
				await recordChannelOutcome(channelId, false)
				await markKeyFailure(key.keyId)
			}

			if (!shouldRetryError(failure)) throw failure

			triedKeys.push(key.fingerprint)
			if (!KEY_FAULTS.has(failure.upstreamStatus ?? 0) || !(await hasUntriedKey(channelId, triedKeys))) {
				triedChannels.push(channelId)
			}

			const isLast = i === maxAttempts - 1
			if (isLast || deadline.expired) throw failure

			// Back off, but never past the budget - sleeping through the
			// remaining time would turn a retryable error into a timeout.
			const delay = Math.min(backoffDelayMs(i), deadline.remainingMs)
			if (delay > 0) {
				try {
					await sleep(delay, request.signal ?? undefined)
				} catch {
					throw GatewayError.from(new DOMException("Aborted", "AbortError"))
				}
			}
		}
	}

	throw lastError ?? GatewayError.from(new Error("retry loop exhausted without an error"))
}
