/**
 * Redis key namespace.
 *
 * Every key the gateway touches is built here so that the blast radius of a
 * rename is one file and so that no user-controlled value is ever concatenated
 * into a key without being escaped first.
 */

import { createHash } from "node:crypto"

/**
 * Colons are the namespace separator, so they must not survive in a segment.
 * A segment that had to be changed also gets a digest of the original: two
 * group names in Cyrillic or Chinese used to become the same underscores, and
 * one group was then answered with the channels cached for the other.
 */
export function seg(value: string): string {
	const text = String(value)
	const safe = text.replace(/[^A-Za-z0-9_.\-*]/g, "_")
	if (safe === text && text.length <= 128) return text
	return `${safe.slice(0, 95)}~${createHash("sha256").update(text).digest("hex").slice(0, 32)}`
}

export const K = {
	/** Cached token record, keyed by the public 8-char key prefix. */
	token: (prefix: string) => `tok:${seg(prefix)}`,
	/** Cached user record. */
	user: (userId: string) => `usr:${seg(userId)}`,
	/** Authoritative-ish hot quota counter for a user. */
	userQuota: (userId: string) => `q:usr:${seg(userId)}`,
	/** Per-token quota counter (only for tokens with their own budget). */
	tokenQuota: (tokenId: string) => `q:tok:${seg(tokenId)}`,
	/** In-flight quota reservation. */
	reservation: (reservationId: string) => `resv:${seg(reservationId)}`,

	/** Requests-per-minute token bucket. scope is user|token|ip|channel. */
	rpm: (scope: string, id: string) => `rl:rpm:${seg(scope)}:${seg(id)}`,
	/** Tokens-per-minute bucket. */
	tpm: (scope: string, id: string) => `rl:tpm:${seg(scope)}:${seg(id)}`,
	/** Successful-requests sliding window (abuse damper). */
	successWindow: (userId: string) => `rl:succ:${seg(userId)}`,
	/** Concurrency gate. */
	concurrency: (scope: string, id: string) => `rl:conc:v2:${seg(scope)}:${seg(id)}`,

	/** Sorted channel candidates for a (group, model) pair. */
	ability: (group: string, model: string) => `ab:${seg(group)}:${seg(model)}`,
	/** Bumped on any ability write; embedded in ability cache entries. */
	abilityGeneration: () => "ab:generation",
	/** Cached channel record. */
	channel: (channelId: string) => `ch:${seg(channelId)}`,
	/** Circuit-breaker state for a channel. */
	channelHealth: (channelId: string) => `chhealth:${seg(channelId)}`,
	/** Round-robin cursor across a channel's key pool. */
	channelKeyIndex: (channelId: string) => `chkey:${seg(channelId)}:idx`,
	/** Sticky routing pin. */
	affinity: (rule: string, hash: string) => `aff:${seg(rule)}:${seg(hash)}`,

	/** Versioned pricing snapshot. */
	pricing: (version: number | string) => `pricing:v${seg(String(version))}`,
	/** Buffered usage rows awaiting a flush to Mongo. */
	usageBuffer: () => "usagebuf",
	/** Idempotency marker for a request id. */
	idempotency: (requestId: string) => `idem:${seg(requestId)}`,
	/** Durable stream of quota mutations pending reconciliation. */
	quotaJournal: () => "quota:journal",
	/** v2 measured settlements waiting for the durable database to recover. */
	quotaSettlementBuffer: () => "quota:settlements:v2",
	/** Distributed lock (cron singleflight). */
	lock: (name: string) => `lock:${seg(name)}`,
	/** Hash of job name -> when it last ran and how it went. */
	cronRuns: () => "cron:runs",
	/** OAuth CSRF state. */
	oauthState: (state: string) => `oauth:${seg(state)}`,
	/** Redemption brute-force counter. */
	redeemAttempts: (subject: string) => `redeem:att:${seg(subject)}`,
	/** Cached upstream DNS resolution decision for the SSRF guard. */
	ssrfVerdict: (host: string) => `ssrf:${seg(host)}`,
} as const

export type KeyBuilder = typeof K
