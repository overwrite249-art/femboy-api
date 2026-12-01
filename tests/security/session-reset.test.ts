process.env.SESSION_SECRET = "console-session-secret-for-tests"

import test from "node:test"
import assert from "node:assert/strict"

import { CSRF_HEADER, assertCsrf, createSession, sessionRetired } from "../../lib/admin/session.ts"
import { config } from "../../lib/config/env.ts"
import type { UserDoc } from "../../lib/db/types.ts"

const user: UserDoc = {
	_id: "u-root",
	username: "root",
	displayName: "Root",
	role: "root",
	status: "enabled",
	group: "default",
	quota: 0,
	usedQuota: 0,
	requestCount: 0,
	createdAt: new Date(),
	updatedAt: new Date(),
}

const VERCEL_VARS = ["PUBLIC_BASE_URL", "VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_ENV"]

function withEnv(values: Record<string, string>, run: () => Promise<void> | void) {
	const saved = Object.fromEntries(VERCEL_VARS.map((name) => [name, process.env[name]]))
	for (const name of VERCEL_VARS) delete process.env[name]
	Object.assign(process.env, values)
	return Promise.resolve(run()).finally(() => {
		for (const name of VERCEL_VARS) {
			if (saved[name] === undefined) delete process.env[name]
			else process.env[name] = saved[name]
		}
	})
}

function write(origin: string, csrf: string): Request {
	return new Request("https://gateway.test/api/admin/users", {
		method: "POST",
		headers: { origin, [CSRF_HEADER]: csrf },
	})
}

test("new sessions carry an issued-at time", async () => {
	const { payload } = await createSession(user)
	assert.equal(typeof payload.iat, "number")
	assert.ok(payload.exp > (payload.iat ?? 0))
})

test("a password reset retires sessions issued before it", () => {
	const reset = new Date("2026-12-01T12:00:00Z")
	const before = Math.floor(reset.getTime() / 1000) - 60
	const after = Math.floor(reset.getTime() / 1000) + 60
	assert.equal(sessionRetired(before, reset), true)
	assert.equal(sessionRetired(after, reset), false)
	assert.equal(sessionRetired(before, undefined), false)
})

test("legacy sessions without iat are retired by a reset", () => {
	assert.equal(sessionRetired(undefined, new Date()), true)
	assert.equal(sessionRetired(undefined, undefined), false)
})

test("the production alias is the default base URL on Vercel production", () =>
	withEnv({
		VERCEL_ENV: "production",
		VERCEL_URL: "femboy-abc123-team.vercel.app",
		VERCEL_PROJECT_PRODUCTION_URL: "femboy-api.vercel.app",
	}, () => {
		assert.equal(config.publicBaseUrl, "https://femboy-api.vercel.app")
	}))

test("an explicit PUBLIC_BASE_URL still wins", () =>
	withEnv({ PUBLIC_BASE_URL: "https://gateway.example.com/", VERCEL_PROJECT_PRODUCTION_URL: "x.vercel.app" }, () => {
		assert.equal(config.publicBaseUrl, "https://gateway.example.com")
	}))

test("console writes are accepted from this deployment's own Vercel hostnames", () =>
	withEnv({
		PUBLIC_BASE_URL: "https://gateway.example.com",
		VERCEL_URL: "femboy-abc123-team.vercel.app",
		VERCEL_PROJECT_PRODUCTION_URL: "femboy-api.vercel.app",
	}, async () => {
		const session = await createSession(user)
		for (const origin of ["https://gateway.example.com", "https://femboy-abc123-team.vercel.app", "https://femboy-api.vercel.app"]) {
			await assertCsrf(write(origin, session.csrf), session.payload)
		}
	}))

test("other origins, including look-alike Vercel hosts, are still refused", () =>
	withEnv({ VERCEL_PROJECT_PRODUCTION_URL: "femboy-api.vercel.app" }, async () => {
		const session = await createSession(user)
		for (const origin of [
			"https://evil.vercel.app",
			"https://femboy-api.vercel.app.evil.test",
			"http://femboy-api.vercel.app",
		]) {
			await assert.rejects(assertCsrf(write(origin, session.csrf), session.payload), /origin is not allowed/)
		}
	}))
