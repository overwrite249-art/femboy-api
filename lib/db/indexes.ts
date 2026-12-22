/**
 * Index catalogue.
 *
 * Indexes are not an optimisation detail here - several of them are the
 * enforcement mechanism for a security property:
 *
 *  - `tokens.keyDigest` unique  : one key cannot be registered twice
 *  - `quota_journal` unique     : billing settlement is exactly-once (GW-009)
 *  - `usage_logs.requestId`     : replayed usage rows cannot double-charge
 *  - `redemption_codes` unique  : a code can be consumed once (GW-020)
 *  - TTL on `oauth_states`      : CSRF states expire without a sweeper
 */

import { COLLECTIONS, usageCollectionName } from "./types.ts"
import type { Database, IndexSpec } from "./driver.ts"

export const INDEXES: Record<string, IndexSpec[]> = {
	coordination_keys: [
		{ key: { expiresAt: 1 }, name: "ttl_coordination_keys", expireAfterSeconds: 0 },
	],
	coordination_items: [
		{ key: { key: 1, generation: 1, position: 1 }, name: "queue_position", unique: true },
		{ key: { expiresAt: 1 }, name: "ttl_coordination_items", expireAfterSeconds: 0 },
	],
	[COLLECTIONS.users]: [
		{ key: { username: 1 }, name: "uniq_username", unique: true },
		{ key: { email: 1 }, name: "uniq_email", unique: true, sparse: true },
		{ key: { githubId: 1 }, name: "uniq_github", unique: true, sparse: true },
		// Multikey: no two accounts can hold the same provider identity.
		{ key: { identities: 1 }, name: "uniq_identity", unique: true, sparse: true },
		{ key: { status: 1, role: 1 }, name: "status_role" },
		{ key: { affCode: 1 }, name: "uniq_aff", unique: true, sparse: true },
	],
	[COLLECTIONS.tokens]: [
		{ key: { keyPrefix: 1 }, name: "uniq_key_prefix", unique: true },
		{ key: { keyDigest: 1 }, name: "uniq_key_digest", unique: true },
		{ key: { userId: 1, status: 1 }, name: "owner_status" },
		{ key: { expiresAt: 1 }, name: "expiry", sparse: true },
	],
	[COLLECTIONS.channels]: [
		{ key: { status: 1, priority: -1 }, name: "status_priority" },
		{ key: { type: 1 }, name: "type" },
		{ key: { name: 1 }, name: "uniq_name", unique: true },
	],
	[COLLECTIONS.channelKeys]: [
		{ key: { channelId: 1, index: 1 }, name: "uniq_channel_index", unique: true },
		{ key: { channelId: 1, status: 1 }, name: "channel_status" },
		{ key: { fingerprint: 1 }, name: "fingerprint" },
	],
	[COLLECTIONS.abilities]: [
		{
			key: { group: 1, model: 1, enabled: 1, priority: -1, weight: -1 },
			name: "routing_lookup",
		},
		{ key: { channelId: 1 }, name: "by_channel" },
	],
	[COLLECTIONS.modelPricing]: [{ key: { updatedAt: -1 }, name: "freshness" }],
	[COLLECTIONS.modelMappings]: [
		{ key: { from: 1, channelId: 1 }, name: "uniq_mapping", unique: true },
	],
	[COLLECTIONS.groupRatios]: [],
	[COLLECTIONS.redemptionCodes]: [
		{ key: { codeDigest: 1 }, name: "uniq_code_digest", unique: true },
		{ key: { status: 1, batchId: 1 }, name: "status_batch" },
		{ key: { expiresAt: 1 }, name: "expiry", sparse: true },
	],
	[COLLECTIONS.quotaJournal]: [
		// The exactly-once anchor: (requestId, kind) can exist at most once.
		{ key: { requestId: 1, kind: 1 }, name: "uniq_request_kind", unique: true },
		{ key: { state: 1, createdAt: 1 }, name: "pending_scan" },
		{ key: { state: 1, expiresAt: 1 }, name: "abandoned_holds" },
		{ key: { userId: 1, createdAt: -1 }, name: "by_user" },
	],
	[COLLECTIONS.tasks]: [
		{ key: { taskId: 1 }, name: "uniq_task", unique: true },
		{ key: { userId: 1, submitTime: -1 }, name: "owner_recent" },
		{ key: { status: 1, nextPollAt: 1 }, name: "poll_queue" },
		{ key: { platform: 1, upstreamTaskId: 1 }, name: "upstream_lookup", sparse: true },
	],
	[COLLECTIONS.usageRollups]: [
		{ key: { scope: 1, key: 1, bucket: 1 }, name: "uniq_rollup", unique: true },
		{ key: { bucket: -1 }, name: "recent" },
	],
	[COLLECTIONS.auditLogs]: [
		{ key: { actorId: 1, createdAt: -1 }, name: "actor_recent" },
		{ key: { targetType: 1, targetId: 1 }, name: "target" },
		// 400 days of retention, then automatic expiry.
		{ key: { createdAt: 1 }, name: "ttl_audit", expireAfterSeconds: 400 * 86_400 },
	],
	[COLLECTIONS.settings]: [],
	[COLLECTIONS.oauthStates]: [
		{ key: { expiresAt: 1 }, name: "ttl_state", expireAfterSeconds: 0 },
	],
	[COLLECTIONS.sessionRevocations]: [
		{ key: { expiresAt: 1 }, name: "ttl_revocation", expireAfterSeconds: 0 },
	],
}

/** Indexes applied to every monthly usage collection. */
export const USAGE_INDEXES: IndexSpec[] = [
	{ key: { requestId: 1 }, name: "uniq_request", unique: true },
	{ key: { userId: 1, createdAt: -1 }, name: "user_recent" },
	{ key: { channelId: 1, createdAt: -1 }, name: "channel_recent" },
	{ key: { model: 1, createdAt: -1 }, name: "model_recent" },
	{ key: { tokenId: 1, createdAt: -1 }, name: "token_recent" },
	{ key: { status: 1, createdAt: -1 }, name: "status_recent" },
	// Usage rows are summarised into rollups; the raw rows expire after 180 days.
	{ key: { createdAt: 1 }, name: "ttl_usage", expireAfterSeconds: 180 * 86_400 },
]

/** Collections checked at the same time; stays below the default pool of 10. */
const INDEX_CONCURRENCY = 6

/**
 * Applies every index. This runs before the first request of each new
 * container, so the collections go side by side: one after another, sixteen
 * round trips to a distant cluster added whole seconds to that request.
 */
export async function ensureIndexes(db: Database, usageBuckets: string[] = []): Promise<string[]> {
	const jobs: Array<[string, IndexSpec[]]> = [
		...Object.entries(INDEXES).filter(([, specs]) => specs.length > 0),
		...usageBuckets.map((bucket): [string, IndexSpec[]] => [usageCollectionName(bucket), USAGE_INDEXES]),
	]
	let next = 0
	async function worker(): Promise<void> {
		while (next < jobs.length) {
			const [name, specs] = jobs[next++]
			await db.collection(name).createIndexes(specs)
		}
	}
	await Promise.all(Array.from({ length: Math.min(INDEX_CONCURRENCY, jobs.length) }, worker))
	return jobs.map(([name, specs]) => `${name}: ${specs.map((s) => s.name).join(", ")}`)
}
