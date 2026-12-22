/**
 * How the deployment itself is doing: how far away the database is, whether
 * the scheduler still shows up, and which version is running. Read by admins
 * only, and it never returns an address or a secret.
 */

import { config } from "../config/env.ts"
import type { CronRun } from "../cron/guard.ts"
import { getDb } from "../db/index.ts"
import { redisCommand } from "../redis/client.ts"
import { K } from "../redis/keys.ts"

/** The most frequent jobs run every minute or two, so an hour is a real gap. */
export const SCHEDULER_SILENCE_MS = 60 * 60_000

export type SchedulerHealth = { lastRunAt: string | null; failing: string[]; jobs: Array<CronRun & { name: string }> }
export type SystemHealth = {
	database: { ok: boolean; ms: number | null }
	region: string | null
	version: string | null
	coordination: string
	uptimeSeconds: number
	scheduler: SchedulerHealth
}

export async function schedulerHealth(): Promise<SchedulerHealth> {
	const stored = (await redisCommand(["HGETALL", K.cronRuns()])) as Record<string, string> | null
	const jobs: SchedulerHealth["jobs"] = []
	for (const [name, value] of Object.entries(stored ?? {})) {
		try {
			const run = JSON.parse(String(value)) as CronRun
			if (typeof run.at === "string" && !Number.isNaN(Date.parse(run.at)))
				jobs.push({ name, at: run.at, ok: run.ok === true, elapsedMs: Number(run.elapsedMs) || 0 })
		} catch {
			// A row this version cannot read is the same as no row.
		}
	}
	jobs.sort((left, right) => right.at.localeCompare(left.at))
	return { lastRunAt: jobs[0]?.at ?? null, failing: jobs.filter((job) => !job.ok).map((job) => job.name), jobs }
}

/** Middle of a few pings, so one slow packet does not decide the verdict. */
async function measureDatabase(samples = 5): Promise<SystemHealth["database"]> {
	try {
		const db = await getDb()
		const times: number[] = []
		for (let index = 0; index < samples; index += 1) {
			const started = performance.now()
			if (!(await db.ping())) return { ok: false, ms: null }
			times.push(performance.now() - started)
		}
		times.sort((left, right) => left - right)
		return { ok: true, ms: Math.round(times[Math.floor(times.length / 2)] * 10) / 10 }
	} catch {
		return { ok: false, ms: null }
	}
}

export async function systemHealth(): Promise<SystemHealth> {
	const [database, scheduler] = await Promise.all([
		measureDatabase(),
		schedulerHealth().catch((): SchedulerHealth => ({ lastRunAt: null, failing: [], jobs: [] })),
	])
	return {
		database,
		region: process.env.VERCEL_REGION || null,
		version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || null,
		coordination: config.coordinationBackend,
		uptimeSeconds: Math.round(process.uptime()),
		scheduler,
	}
}
