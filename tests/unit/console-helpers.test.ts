import test from "node:test"
import assert from "node:assert/strict"
import { auditSentence } from "../../lib/console/audit-text.ts"
import { readChatStream } from "../../lib/console/playground.ts"
import { linkError, signInError } from "../../lib/console/sign-in-errors.ts"
import { DEFAULT_PREFERENCES, FALLBACKS_GLOBAL, chosenPreferences, preferencesBootScript } from "../../lib/console/preferences.ts"

const stream = (...parts: string[]) => {
	const encoder = new TextEncoder()
	return new Response(new ReadableStream({
		start(controller) {
			for (const part of parts) controller.enqueue(encoder.encode(part))
			controller.close()
		},
	}))
}

test("chat streams survive pieces split anywhere, keep-alives and unknown events", async () => {
	let text = "", tokens = 0
	await readChatStream(
		stream(': ping\n\ndata: {"choices":[{"del', 'ta":{"content":"Hi "}}]}\n\n', 'data: not json\r\n\r\ndata: {"choices":[{"delta":{"content":"there"}}]}\n\n', 'data: {"choices":[],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n'),
		(chunk) => { text += chunk.text; tokens = chunk.tokens ?? tokens },
	)
	assert.equal(text, "Hi there")
	assert.equal(tokens, 9)
})
test("chat streams surface provider errors and stay bounded", async () => {
	await assert.rejects(readChatStream(stream('data: {"error":{"message":"overloaded"}}\n\n'), () => {}), /overloaded/)
	await assert.rejects(readChatStream(stream("data: ".padEnd(64, "x")), () => {}, 32), /display limit/)
})
test("audit rows read as sentences", () => {
	const names = { u1: "olha", c1: "primary" }
	assert.deepEqual(auditSentence({ action: "user.balance", targetType: "user", targetId: "u1", meta: { delta: 2_500_000, note: "December" } }, names, 500_000), {
		text: "changed the balance of", target: "olha", href: "/console/users?open=u1", notes: "added $5.00 · note: December",
	})
	assert.equal(auditSentence({ action: "channel.update", targetType: "channel", targetId: "c1", meta: { status: "disabled" } }, names).notes, "state: off")
	assert.equal(auditSentence({ action: "channel.delete", targetType: "channel", targetId: "gone" }, names).text, "deleted a channel")
	assert.equal(auditSentence({ action: "channel.test", targetType: "channel", targetId: "*" }, names).text, "tested every channel")
	assert.equal(auditSentence({ action: "auth.discord.login", targetType: "user", targetId: "u1" }, names).text, "signed in with discord")
	assert.equal(auditSentence({ action: "pricing.delete", targetType: "pricing", targetId: "%E0%A4%A" }, names).target, "%E0%A4%A")
})
test("light effects are decided before first paint", () => {
	const run = (navigator: object, stored = "{}") => {
		const dataset: Record<string, string> = {}
		new Function("navigator", "localStorage", "sessionStorage", "document", preferencesBootScript())(
			navigator, { getItem: (key: string) => (key.includes("prefs") ? stored : null) }, { getItem: () => null }, { documentElement: { dataset } },
		)
		return dataset
	}
	// Everybody starts with all effects, whatever the device says about itself.
	assert.equal(DEFAULT_PREFERENCES.effects, "full")
	assert.equal(run({ deviceMemory: 1, hardwareConcurrency: 1, connection: { saveData: true } }).lite, "off")
	const automatic = '{"effects":"auto"}'
	assert.equal(run({ deviceMemory: 8, hardwareConcurrency: 8 }, automatic).lite, "off")
	assert.equal(run({ deviceMemory: 2, hardwareConcurrency: 8 }, automatic).lite, "on")
	assert.equal(run({ deviceMemory: 4, hardwareConcurrency: 4 }, automatic).lite, "on")
	assert.equal(run({ connection: { saveData: true } }, automatic).lite, "on")
	assert.equal(run({}, automatic).lite, "off")
	assert.equal(run({ deviceMemory: 1 }, '{"effects":"full"}').lite, "off")
	assert.equal(run({ deviceMemory: 8 }, '{"effects":"lite"}').lite, "on")
})

test("the boot script hands the operator's defaults to the preferences page", () => {
	const document = { documentElement: { dataset: {} as Record<string, string> } }
	const storage = { getItem: (key: string) => (key === "femboy-ui-prefs" ? '{"density":"compact","accent":"nope"}' : null) }
	try {
		new Function("navigator", "localStorage", "sessionStorage", "document", preferencesBootScript({ theme: "dark", accent: "mint", cats: "calm" }))({}, storage, storage, document)
		const given = (globalThis as Record<string, any>)[FALLBACKS_GLOBAL]
		assert.deepEqual([given.theme, given.accent, given.cats, given.density], ["dark", "mint", "calm", "comfortable"])
		assert.deepEqual([document.documentElement.dataset.accent, document.documentElement.dataset.density], ["mint", "compact"])
	} finally {
		delete (globalThis as Record<string, any>)[FALLBACKS_GLOBAL]
	}
	// Only a real choice is kept, so later operator defaults still apply.
	assert.deepEqual(chosenPreferences({ density: "compact", accent: "nope", unknown: "x" }), { density: "compact" })
	assert.deepEqual(chosenPreferences(null), {})
})

test("provider sign-in reasons are explained, unknown ones generically", () => {
	for (const code of ["cancelled", "expired", "not_linked", "inactive", "rate_limited", "unavailable"])
		assert.notEqual(signInError(code), signInError("failed"), code)
	assert.match(linkError("taken"), /already linked/)
	// The code comes from the address bar.
	assert.equal(signInError("constructor"), signInError("failed"))
	assert.equal(linkError("<b>"), linkError("failed"))
})
