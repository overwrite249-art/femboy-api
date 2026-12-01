import test, { beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { pbkdf2Sync } from "node:crypto"
import { handleAuthRequest } from "../../lib/admin/login.ts"
import { handleAdminRequest } from "../../lib/admin/router.ts"
import { createUser, createToken, updateUser, setUserPassword } from "../../lib/admin/store.ts"
import { hashPassword } from "../../lib/admin/password.ts"
import { createSession, assertCsrf, readSession, SESSION_COOKIE, CSRF_HEADER } from "../../lib/admin/session.ts"
import { authenticate } from "../../lib/auth/authenticate.ts"
import { safeRedirect } from "../../lib/http/redirect.ts"
import { setDb, users, oauthStates } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { GatewayError } from "../../lib/http/errors.ts"

const originalFetch = globalThis.fetch
const originalNow = Date.now
const environment = { ...process.env }

beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	Object.assign(process.env, { NODE_ENV: "test" })
	process.env.SESSION_SECRET = "hardening-session-fixture"
	process.env.KEY_PEPPER = "hardening-pepper-fixture"
	process.env.IP_HASH_SECRET = "hardening-ip-fixture"
	process.env.MIN_AUTH_LATENCY_MS = "0"
	process.env.PUBLIC_BASE_URL = "https://gateway.test"
	process.env.REGISTRATION_ENABLED = "true"
	process.env.GITHUB_CLIENT_ID = "fixture-client"
	process.env.GITHUB_CLIENT_SECRET = "fixture-secret"
	delete process.env.ADMIN_ALLOWED_CIDRS
})

afterEach(() => {
	globalThis.fetch = originalFetch
	Date.now = originalNow
	for (const key of Object.keys(process.env)) {
		if (!(key in environment)) delete process.env[key]
	}
	Object.assign(process.env, environment)
})

function request(path: string, method = "POST", body?: unknown, headers: Record<string, string> = {}) {
	return new Request(`https://gateway.test/api/${path}`, {
		method,
		headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9", ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	})
}

const ENV_PASSWORD = "env-root-password-fixture"

async function signIn(username: string, password: string) {
	return handleAuthRequest(request("auth/login", "POST", { username, password }), ["login"])
}

test("ROOT_PASSWORD from the environment signs root in instead of the stored hash", async () => {
	await createUser({ username: "root", role: "root", quota: 0 }, await hashPassword("old database password"))
	process.env.ROOT_PASSWORD = ENV_PASSWORD
	assert.equal((await signIn("root", ENV_PASSWORD)).status, 200)
	assert.equal((await signIn("root", "old database password")).status, 403)
	assert.equal((await signIn("root", ENV_PASSWORD + "x")).status, 403)
})

test("without ROOT_PASSWORD the stored hash still applies", async () => {
	await createUser({ username: "root", role: "root", quota: 0 }, await hashPassword("old database password"))
	delete process.env.ROOT_PASSWORD
	assert.equal((await signIn("root", "old database password")).status, 200)
})

test("ROOT_PASSWORD never signs in a non-root account with that name", async () => {
	await createUser({ username: "root", role: "user", quota: 0 })
	process.env.ROOT_PASSWORD = ENV_PASSWORD
	assert.equal((await signIn("root", ENV_PASSWORD)).status, 403)
})

test("ROOT_PASSWORD creates root on an empty database, but never a second root", async () => {
	process.env.ROOT_PASSWORD = ENV_PASSWORD
	assert.equal((await signIn("root", ENV_PASSWORD)).status, 200)
	const root = await (await users()).findOne({ username: "root" })
	assert.equal(root?.role, "root")

	setDb(new MemoryDatabase())
	await createUser({ username: "owner", role: "root", quota: 0 })
	assert.equal((await signIn("root", ENV_PASSWORD)).status, 403)
	assert.equal(await (await users()).findOne({ username: "root" }), null)
})

test("the console cannot set a database password that ROOT_PASSWORD would ignore", async () => {
	const root = await createUser({ username: "root", role: "root", quota: 0 })
	process.env.ROOT_PASSWORD = ENV_PASSWORD
	await assert.rejects(setUserPassword(root._id, "another long password"), /ROOT_PASSWORD/)
})
