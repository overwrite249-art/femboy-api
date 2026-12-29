/**
 * Asynchronous task tracking.
 *
 * Midjourney, Suno, Kling and the video providers do not answer a generation
 * request; they accept it and hand back a job id to poll. That creates a
 * problem the synchronous relay never has: an identifier that outlives the
 * request, is handed to a client, and can be used later to fetch a result.
 *
 * Finding GW-019 is about exactly that identifier. Providers hand out ids that
 * are short, sequential, or otherwise guessable, and a gateway that forwards
 * them verbatim lets one customer poll another customer's job by counting. So:
 *
 *   - The client only ever sees `taskId`, 28 alphanumeric characters of CSPRNG
 *     output (about 166 bits). It is not derived from anything.
 *   - The provider's own id lives in `upstreamTaskId` and is never serialised
 *     into a response.
 *   - Every fetch re-checks ownership against the caller's identity.
 *   - A task that belongs to someone else is reported as **absent**, not
 *     forbidden. "You may not see this" still confirms that it exists.
 *
 * Quota is settled at submit time rather than on completion. The provider bills
 * for accepting the job, and these platforms price per call rather than per
 * token, so charging once at submission is both simpler and correct. Tasks
 * therefore carry `quotaSettled: true` from creation; the field exists so a
 * future per-result price can be added without a migration.
 */

import { COLLECTIONS, getDb, tasks } from "../db/index.ts"
import type { Database } from "../db/driver.ts"
import type { TaskDoc, TaskPlatform, TokenDoc, UserDoc } from "../db/types.ts"
import { notFound } from "../http/errors.ts"
import { randomAlphanumeric, randomHex } from "../util/crypto.ts"
import { sanitizeParsed } from "../util/json.ts"

/** The narrow slice of an identity that ownership needs. */
export type TaskActor = { userId: string; role: string }

export const TERMINAL_STATUSES: Array<TaskDoc["status"]> = ["success", "failure", "expired"]

export function isTerminal(status: TaskDoc["status"]): boolean {
	return TERMINAL_STATUSES.includes(status)
}

/**
 * Backoff between polls. Front-loaded because most jobs finish quickly, then
 * widening so a slow queue does not cost a poll every few seconds for an hour.
 */
export const POLL_BACKOFF_MS = [3_000, 8_000, 15_000, 30_000, 60_000, 120_000]
export const MAX_POLL_COUNT = 240
export const TASK_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const SCAN_LIMIT = 500

export function nextPollDelayMs(pollCount: number): number {
	const index = Math.min(Math.max(0, pollCount), POLL_BACKOFF_MS.length - 1)
	return POLL_BACKOFF_MS[index] ?? 120_000
}

export function newTaskId(): string {
	return "task-" + randomAlphanumeric(28)
}

export async function createTask(input: {
	platform: TaskPlatform
	action: string
	userId: string
	tokenId: string
	channelId: string
	channelKeyId?: string
	model: string
	quota: number
	tokenLimited?: boolean
	properties?: Record<string, unknown>
}): Promise<TaskDoc> {
	const now = new Date()
	const doc: TaskDoc = {
		_id: randomHex(12),
		taskId: newTaskId(),
		platform: input.platform,
		action: input.action,
		userId: input.userId,
		tokenId: input.tokenId,
		channelId: input.channelId,
		...(input.channelKeyId ? { channelKeyId: input.channelKeyId } : {}),
		model: input.model,
		status: "pending",
		progress: "0%",
		quota: input.quota,
		quotaSettled: true,
		tokenLimited: input.tokenLimited !== false,
		submitTime: now,
		pollCount: 0,
		nextPollAt: new Date(now.getTime() + nextPollDelayMs(0)),
		// Never the prompt. Shape only (GW-023).
		properties: input.properties ?? {},
	}
	await (await tasks()).insertOne(doc)
	return doc
}

export async function findTask(taskId: string): Promise<TaskDoc | null> {
	if (!taskId) return null
	return await (await tasks()).findOne({ taskId })
}

export async function requireTask(taskId: string, actor: TaskActor): Promise<TaskDoc> {
	if (!/^task-[A-Za-z0-9]{28}$/.test(taskId)) throw notFound("no such task")
	const elevated = actor.role === "admin" || actor.role === "root"
	const doc = await (await tasks()).findOne({ taskId, ...(elevated ? {} : { userId: actor.userId }) })
	if (!doc) throw notFound("no such task")
	return doc
}

export async function listTasks(
	actor: TaskActor,
	options: { limit?: number; skip?: number } = {},
): Promise<TaskDoc[]> {
	const limit = Math.min(Math.max(1, options.limit ?? 50), 200)
	const elevated = actor.role === "admin" || actor.role === "root"
	const filter: Record<string, unknown> = elevated ? {} : { userId: actor.userId }
	return await (await tasks()).find(filter, {
		sort: { submitTime: -1 },
		limit,
		skip: Math.max(0, options.skip ?? 0),
	})
}

export async function updateTask(taskId: string, patch: Partial<TaskDoc>): Promise<void> {
	await (await tasks()).updateOne({ taskId }, { $set: patch as Record<string, unknown> })
}

/**
 * Records a poll result, unless the job already ended. Runs overlap when a
 * provider is slow, and a late "still running" must not reopen a job that a
 * quicker run has already closed and refunded.
 */
export async function updateOpenTask(taskId: string, patch: Partial<TaskDoc>): Promise<boolean> {
	const result = await (await tasks()).updateOne(
		{ taskId, status: { $nin: TERMINAL_STATUSES } },
		{ $set: patch as Record<string, unknown> },
	)
	return result.matchedCount > 0
}

export async function markSubmitted(taskId: string, upstreamTaskId: string): Promise<void> {
	await updateTask(taskId, {
		upstreamTaskId,
		status: "submitted",
		startTime: new Date(),
		nextPollAt: new Date(Date.now() + nextPollDelayMs(0)),
	})
}

/**
 * Tasks ready for another poll.
 *
 * Scanned and filtered in process rather than with a range query, so the
 * in-memory twin behaves identically to Mongo. The collection is bounded by the
 * 24 hour expiry; an index-backed range query is a later optimisation and would
 * change nothing about the result.
 */
export async function dueTasks(limit = 50): Promise<TaskDoc[]> {
	return (await tasks()).find({
		status: { $nin: TERMINAL_STATUSES },
		$or: [{ nextPollAt: { $exists: false } }, { nextPollAt: null }, { nextPollAt: { $lte: new Date() } }],
	}, { sort: { nextPollAt: 1, submitTime: 1 }, limit: Math.max(1, Math.min(SCAN_LIMIT, Math.trunc(limit))) })
}

export function isExpired(doc: TaskDoc, now = Date.now()): boolean {
	if (doc.pollCount >= MAX_POLL_COUNT) return true
	return now - new Date(doc.submitTime).getTime() >= TASK_MAX_AGE_MS
}

/** The client-facing view. Deliberately omits every internal identifier. */
export function publicTask(doc: TaskDoc): Record<string, unknown> {
	return {
		id: doc.taskId,
		object: "task",
		platform: doc.platform,
		action: doc.action,
		model: doc.model,
		status: doc.status,
		progress: doc.progress,
		quota: doc.quota,
		submitTime: new Date(doc.submitTime).toISOString(),
		startTime: doc.startTime ? new Date(doc.startTime).toISOString() : null,
		finishTime: doc.finishTime ? new Date(doc.finishTime).toISOString() : null,
		result: rewriteTaskId(doc.result ?? null, doc.upstreamTaskId ?? "", doc.taskId),
		failReason: doc.failReason ?? null,
	}
}

const MJ_STATUS: Record<string, string> = {
	pending: "NOT_START",
	submitted: "SUBMITTED",
	in_progress: "IN_PROGRESS",
	success: "SUCCESS",
	failure: "FAILURE",
	expired: "FAILURE",
}

/** Midjourney's own response shape, with our id substituted for theirs. */
export function mjTaskView(doc: TaskDoc): Record<string, unknown> {
	const result = doc.result ?? {}
	const imageUrl = typeof result.imageUrl === "string" ? result.imageUrl : ""
	return {
		id: doc.taskId,
		action: doc.action.toUpperCase(),
		status: MJ_STATUS[doc.status] ?? "NOT_START",
		progress: doc.progress,
		description: doc.failReason ?? "",
		submitTime: new Date(doc.submitTime).getTime(),
		startTime: doc.startTime ? new Date(doc.startTime).getTime() : 0,
		finishTime: doc.finishTime ? new Date(doc.finishTime).getTime() : 0,
		imageUrl,
		failReason: doc.failReason ?? "",
		properties: {},
	}
}

/**
 * A Dify run comes first: its reply has a task_id too, but that one only stops
 * the run, and asking for the result by it finds nothing.
 */
const ID_FIELDS = ["workflow_run_id", "result", "task_id", "taskId", "id", "job_id", "jobId", "request_id"]

/** Finds whatever the provider called its job id, without trusting the shape. */
export function extractUpstreamTaskId(value: unknown, depth = 0): string {
	if (depth > 3 || !value || typeof value !== "object") return ""
	const record = value as Record<string, unknown>
	for (const field of ID_FIELDS) {
		const found = record[field]
		if (typeof found === "string" && found.length > 0) return found
		if (typeof found === "number" && Number.isFinite(found)) return String(found)
	}
	// Suno's submit reply is { code, message, data: "<id>" }. A word such as
	// "completed" in the same place is not an id.
	if (typeof record.data === "string" && /^(?=.*\d)[\w-]{8,}$/.test(record.data)) return record.data
	for (const nested of ["data", "result", "task", "output"]) {
		const child = record[nested]
		if (child && typeof child === "object") {
			const found = extractUpstreamTaskId(child, depth + 1)
			if (found) return found
		}
	}
	return ""
}

/**
 * Replaces every echo of the provider's id with ours, wherever it appears.
 *
 * Providers repeat their id in several places, and missing one of them leaks a
 * pollable identifier. A bounded deep replacement is more reliable than a list
 * of known field names.
 */
export function rewriteTaskId(value: unknown, from: string, to: string, depth = 0): unknown {
	if (depth === 0) value = sanitizeParsed(value)
	if (!from) return value
	if (typeof value === "string") return value === from ? to : value
	if (typeof value === "number") return String(value) === from ? to : value
	if (Array.isArray(value)) return value.map((item) => rewriteTaskId(item, from, to, depth + 1))
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {}
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			out[key] = rewriteTaskId(item, from, to, depth + 1)
		}
		return out
	}
	return value
}

/**
 * Returns the charge for a job the provider reported as failed.
 *
 * Submission settles the quota up front, because a job can take minutes and
 * the request that started it is long gone. Without this, a provider-side
 * failure kept the user's money. The claim (quotaRefunded) and the credit
 * commit in one transaction, so a poll that runs twice refunds once.
 * Expired jobs are not refunded: the provider may still have done the work.
 */
export async function refundFailedTask(taskId: string): Promise<number> {
	return await (await getDb()).transaction((db) => refundWithin(db, taskId))
}

/**
 * Closes a job as failed and returns its charge, in one transaction. A failed
 * job is never polled again, so closing it first and refunding afterwards
 * kept the money for good whenever the refund hit a database error. This way
 * the job stays open instead and the next poll tries both again.
 */
export async function failTask(taskId: string, patch: Partial<TaskDoc>): Promise<boolean> {
	return await (await getDb()).transaction(async (db) => {
		const closed = await db.collection<TaskDoc>(COLLECTIONS.tasks).updateOne(
			{ taskId, status: { $nin: TERMINAL_STATUSES } },
			{ $set: { ...patch, status: "failure", finishTime: new Date() } },
		)
		if (!closed.matchedCount) return false
		await refundWithin(db, taskId)
		return true
	})
}

async function refundWithin(db: Database, taskId: string): Promise<number> {
	const claimed = await db.collection<TaskDoc>(COLLECTIONS.tasks).findOneAndUpdate(
		{ taskId, status: "failure", quotaRefunded: { $ne: true }, quota: { $gt: 0 } },
		{ $set: { quotaRefunded: true, refundedAt: new Date() } },
	)
	if (!claimed) return 0
	const amount = Math.max(0, Math.floor(Number(claimed.quota) || 0))
	if (amount === 0) return 0
	await db.collection<UserDoc>(COLLECTIONS.users).updateOne(
		{ _id: claimed.userId },
		{ $inc: { quota: amount, usedQuota: -amount }, $set: { updatedAt: new Date() } },
	)
	await db.collection<TokenDoc>(COLLECTIONS.tokens).updateOne(
		{ _id: claimed.tokenId, userId: claimed.userId },
		{ $inc: { ...(claimed.tokenLimited !== false ? { quota: amount } : {}), usedQuota: -amount } },
	)
	return amount
}
