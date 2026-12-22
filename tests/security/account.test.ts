process.env.SESSION_SECRET = "account-test-session-secret"
process.env.KEY_PEPPER = "account-test-pepper"
process.env.IP_HASH_SECRET = "account-test-ip-secret"
process.env.CHANNEL_KEY_MASTER = "unit-test-master-key-0123456789abcdef"
process.env.MIN_AUTH_LATENCY_MS = "0"
process.env.TRUSTED_PROXY_HOPS = "1"

import test from "node:test"
import assert from "node:assert/strict"

import { handleAdminRequest } from "../../lib/admin/router.ts"
import { attentionList, createRedemptionBatch, redeemCode, usageSummary } from "../../lib/admin/catalog.ts"
import { hashPassword } from "../../lib/admin/password.ts"
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, createSession } from "../../lib/admin/session.ts"
import { adjustBalance, createChannel, createToken, createUser, getUser, listTokens, listUsers, updateChannel, updateUser } from "../../lib/admin/store.ts"
import { channelKeys, setDb, tokens } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { UserDoc } from "../../lib/db/types.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { clearSiteSettingsCache, updateSiteSettings } from "../../lib/site/settings.ts"
import { persist } from "../../lib/usage/index.ts"

function fresh() {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	clearSiteSettingsCache()
}

/** Calls the admin API the way the console does: cookie plus CSRF header. */
async function as(user: UserDoc, method: string, path: string, body?: unknown) {
	const session = await createSession(user)
	const response = await handleAdminRequest(
		new Request("https://gateway.test/api/admin/" + path, {
			method,
			headers: {
				cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${session.csrf}`,
				[CSRF_HEADER]: session.csrf,
				origin: "http://localhost:3000",
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
		path.split("?")[0].split("/"),
	)
	return { status: response.status, body: (await response.json()) as Record<string, any> }
}

test("my account shows the caller's own keys and never a digest or verifier", async () => {
	fresh()
	const mine = await createUser({ username: "olha", quota: 10 }, await hashPassword("a-long-password"))
	const other = await createUser({ username: "lev" })
	await createToken({ userId: mine._id, name: "laptop" })
	await createToken({ userId: other._id, name: "not yours" })
	const { status, body } = await as(mine, "GET", "me")
	assert.equal(status, 200)
	assert.deepEqual(body.keys.map((key: { name: string }) => key.name), ["laptop"])
	assert.equal(body.user.hasPassword, true)
	const text = JSON.stringify(body)
	for (const secret of ["keyDigest", "passwordHash", "passwordSalt"]) assert.ok(!text.includes(secret), secret)
})

test("own keys: off by default, then allowed, capped, and never on someone else's account", async () => {
	fresh()
	const user = await createUser({ username: "olha", quota: 10 })
	const other = await createUser({ username: "lev" })
	assert.equal((await as(user, "POST", "me/keys", { name: "app" })).status, 403)

	await updateSiteSettings({ access: { selfServiceKeys: true } })
	const made = await as(user, "POST", "me/keys", { name: "app", userId: other._id, group: "vip", unlimitedQuota: false })
	assert.equal(made.status, 201)
	assert.match(made.body.key, /^sk-/)
	const stored = await (await tokens()).findOne({ _id: made.body.token._id })
	assert.equal(stored?.userId, user._id)
	assert.equal(stored?.group, undefined)

	const foreign = (await createToken({ userId: other._id, name: "theirs" })).token
	for (const [method, path] of [["DELETE", "me/keys/" + foreign._id], ["PATCH", "me/keys/" + foreign._id], ["POST", `me/keys/${foreign._id}/rotate`]] as const) {
		assert.equal((await as(user, method, path, method === "DELETE" ? undefined : { name: "x" })).status, 404, path)
	}
	assert.ok(await (await tokens()).findOne({ _id: foreign._id }))
})

test("a relay key cannot mint keys or change the password of its owner", async () => {
	fresh()
	await updateSiteSettings({ access: { selfServiceKeys: true } })
	const user = await createUser({ username: "olha", quota: 10 })
	const { key } = await createToken({ userId: user._id, name: "leaked", unlimitedQuota: true })
	for (const [path, body] of [["me/keys", { name: "more" }], ["me/password", { password: "another-long-one" }]] as const) {
		const response = await handleAdminRequest(
			new Request("https://gateway.test/api/admin/" + path, { method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body) }),
			path.split("/"),
		)
		assert.equal(response.status, 403, path)
	}
})

test("changing a password needs the current one and ends every session", async () => {
	fresh()
	const user = await createUser({ username: "olha" }, await hashPassword("the-first-password"))
	assert.equal((await as(user, "POST", "me/password", { current: "wrong-password", password: "the-second-password" })).status, 400)
	assert.equal((await as(user, "POST", "me/password", { current: "the-first-password", password: "the-second-password" })).status, 200)
	assert.ok((await getUser(user._id)).sessionsValidAfter)
})

test("balance changes add up atomically and never go below zero", async () => {
	fresh()
	const user = await createUser({ username: "olha", quota: 100 })
	await Promise.all([adjustBalance(user._id, 50), adjustBalance(user._id, -30), adjustBalance(user._id, 5)])
	assert.equal((await getUser(user._id)).quota, 125)
	await assert.rejects(adjustBalance(user._id, -126), /smaller than/)
	for (const bad of [0, 1.5, Number.NaN, "10", null]) await assert.rejects(adjustBalance(user._id, bad), /whole number/)
	assert.equal((await getUser(user._id)).quota, 125)
})

test("nobody can lock the gateway out of its last root account", async () => {
	fresh()
	const root = await createUser({ username: "root", role: "root" })
	await assert.rejects(updateUser(root._id, { role: "user" }), /last active root/)
	await assert.rejects(updateUser(root._id, { status: "disabled" }), /last active root/)
	const second = await createUser({ username: "second", role: "root" })
	assert.equal((await as(second, "PATCH", "users/" + second._id, { role: "user" })).status, 403)
	assert.equal((await as(second, "DELETE", "users/" + second._id)).status, 403)
	assert.equal((await as(second, "PATCH", "users/" + root._id, { role: "admin" })).status, 200)
})

test("bulk changes report per account and respect who may manage whom", async () => {
	fresh()
	await createUser({ username: "root", role: "root" })
	const admin = await createUser({ username: "mira", role: "admin" })
	const peer = await createUser({ username: "peer", role: "admin", quota: 1 })
	const member = await createUser({ username: "olha", quota: 1 })
	const { body } = await as(admin, "POST", "users/bulk", { ids: [peer._id, member._id, "missing"], action: "credit", amount: 9 })
	assert.equal(body.done, 1)
	assert.equal(body.failed.length, 2)
	assert.equal((await getUser(member._id)).quota, 10)
	assert.equal((await getUser(peer._id)).quota, 1)
	assert.equal((await as(admin, "POST", "users/bulk", { ids: [member._id], action: "promote" })).status, 400)
})

test("duplicate emails and channel names are explained, not a server error", async () => {
	fresh()
	await createUser({ username: "one", email: "a@example.com" })
	const two = await createUser({ username: "two" })
	await assert.rejects(createUser({ username: "three", email: "a@example.com" }), /already in use/)
	await assert.rejects(updateUser(two._id, { email: "a@example.com" }), /already in use/)
	await assert.rejects(updateUser(two._id, { email: "nonsense" }), /valid email/)
	await assert.rejects(updateUser(two._id, { rpmLimit: -5 }), /zero or more/)
	const make = (name: string) => createChannel({ name, type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"] })
	const first = await make("primary")
	await assert.rejects(make("primary"), /already exists/)
	const second = await make("backup")
	await assert.rejects(updateChannel(second._id, { name: "primary" }), /already exists/)
	assert.equal(await (await channelKeys()).countDocuments({ channelId: first._id }), 1)
})

test("clearing a channel's groups falls back to default instead of hiding it from everyone", async () => {
	fresh()
	const channel = await createChannel({ name: "primary", type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"], groups: ["vip"] })
	assert.deepEqual((await updateChannel(channel._id, { groups: [] })).groups, ["default"])
})

test("search is literal text, finds people by name and keys by owner, and hides deleted accounts", async () => {
	fresh()
	const olha = await createUser({ username: "olha", displayName: "Olha K.", email: "o@example.com" })
	const gone = await createUser({ username: "gone" })
	await updateUser(gone._id, { status: "deleted" })
	await createToken({ userId: olha._id, name: "laptop" })
	assert.deepEqual((await listUsers({ q: "OLHA k." })).map((user) => user.username), ["olha"])
	assert.equal((await listUsers({ q: ".*" })).length, 0)
	assert.deepEqual((await listUsers()).map((user) => user.username), ["olha"])
	assert.deepEqual((await listUsers({ status: "deleted" })).map((user) => user.username), ["gone"])
	assert.deepEqual((await listTokens(undefined, { q: "olha" })).map((key) => key.name), ["laptop"])
	assert.equal((await listTokens(undefined, { q: "(" })).length, 0)
})

test("revoking a batch stops unused codes and leaves redeemed credit alone", async () => {
	fresh()
	const root = await createUser({ username: "root", role: "root" })
	const user = await createUser({ username: "olha" })
	const batch = await createRedemptionBatch({ count: 3, quota: 50, createdBy: root._id })
	await redeemCode(batch.codes[0], user._id)
	const { body } = await as(root, "DELETE", "redemption/batch/" + batch.batchId)
	assert.equal(body.revoked, 2)
	await assert.rejects(redeemCode(batch.codes[1], user._id), /not valid/)
	assert.equal((await getUser(user._id)).quota, 50)
})

test("daily totals line up with the month and one person's view holds only their rows", async () => {
	fresh()
	const now = new Date()
	const row = (id: string, userId: string, quota: number, status = "success") => ({
		_id: id, requestId: id, userId, tokenId: "t", channelId: "c", group: "default", model: "m", mappedModel: "m", billedModel: "m",
		endpoint: "/v1/chat/completions", dialect: "openai", stream: false, promptTokens: 2, completionTokens: 3, cachedTokens: 0,
		cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, imageTokens: 0, audioPromptTokens: 0, audioCompletionTokens: 0, reasoningTokens: 0,
		toolCalls: {}, quota, elapsedMs: 1, firstByteMs: 1, retries: 0, status, httpStatus: 200, ipHash: "", createdAt: now,
	})
	await persist([row("a", "u1", 5), row("b", "u1", 7, "error"), row("c", "u2", 100)] as never)
	const all = await usageSummary()
	assert.equal(all.daily.at(-1)?.day, now.toISOString().slice(0, 10))
	assert.equal(all.daily.reduce((sum, day) => sum + day.quota, 0), all.quota)
	assert.deepEqual(all.topUsers.map((user) => user.id), ["u2", "u1"])
	assert.deepEqual(all.byChannel.c, { requests: 3, errors: 1, quota: 112 })
	const own = await usageSummary(undefined, "u1")
	assert.deepEqual([own.requests, own.errors, own.quota], [2, 1, 12])
	assert.deepEqual(own.topModels, [])
})

test("the overview points at what needs an operator", async () => {
	fresh()
	assert.deepEqual((await attentionList()).map((item) => item.id), ["no-channel"])
	const channel = await createChannel({ name: "primary", type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"] })
	const user = await createUser({ username: "olha", quota: 0 })
	await createToken({ userId: user._id, name: "app", expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
	assert.deepEqual((await attentionList()).map((item) => item.id), ["balance", "expiring"])
	assert.ok(channel._id)
})
