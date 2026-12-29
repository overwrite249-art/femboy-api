import test from "node:test"
import assert from "node:assert/strict"
import {
	changedFields,
	csvCell,
	curlExample,
	expiryFrom,
	keepEdits,
	keyState,
	matchesSearch,
	monthBucket,
	moveByOne,
	toCsv,
	tokenState,
} from "../../lib/console/client-utils.ts"
import {
	readBoundedResponse,
	responseMessage,
} from "../../lib/console/playground.ts"

test("console search is case-insensitive, multi-term, and handles missing fields", () => {
	assert.equal(
		matchesSearch("OPEN primary", "OpenAI", "my-primary", undefined),
		true,
	)
	assert.equal(matchesSearch("open missing", "OpenAI", "primary"), false)
	assert.equal(matchesSearch(" ", null), true)
	assert.equal(matchesSearch("claude", ["gpt-4o", "claude-sonnet"]), true)
})
test("CSV cells quote correctly and neutralize spreadsheet formulas", () => {
	for (const value of [
		"=1+1",
		"+cmd",
		"-1+cmd",
		"@SUM(1)",
		" \t=HYPERLINK(1)",
		"\u0000=1",
		"\tcell",
		"\rtext",
		"\ntext",
	])
		assert.ok(csvCell(value).startsWith("\"'"))
	assert.equal(csvCell('hello,"world"'), '"hello,""world"""')
	assert.equal(csvCell(null), '""')
	assert.equal(
		toCsv(["Model", "Count"], [["a,b", 0]]),
		'"Model","Count"\r\n"a,b","0"\r\n',
	)
})
test("usage month inputs become exact UTC bucket identifiers", () => {
	assert.equal(monthBucket("2026-09"), "202609")
	for (const value of [
		"2026-13",
		"2026-00",
		"2026-1",
		"",
		"202609",
		"2026-09&x=1",
	])
		assert.equal(monthBucket(value), "")
})
test("expired enabled tokens are visibly distinguished from disabled keys", () => {
	assert.equal(
		tokenState(
			{ status: "enabled", expiresAt: "2026-01-01T00:00:00Z" },
			Date.parse("2026-01-02"),
		),
		"expired",
	)
	assert.equal(tokenState({ status: "enabled", expiresAt: null }), "enabled")
	assert.equal(
		tokenState({ status: "disabled", expiresAt: "2020-01-01" }),
		"disabled",
	)
})
test("a key that ran out is called expired, also after the hourly job turned it off", () => {
	const now = Date.parse("2026-01-02")
	const past = "2026-01-01T00:00:00Z"
	assert.equal(keyState({ status: "enabled", expiresAt: past }, now), "expired")
	assert.equal(keyState({ status: "disabled", expiresAt: past }, now), "expired")
	assert.equal(keyState({ status: "disabled", expiresAt: "2027-01-01" }, now), "off")
	assert.equal(keyState({ status: "enabled", expiresAt: null }, now), "on")
})
test("site settings send only what changed and keep edits over newer values", () => {
	const base = { branding: { name: "a", tagline: "t" }, access: { quota: 0 } }
	const form = { branding: { name: "b", tagline: "t" }, access: { quota: 0 } }
	assert.deepEqual(changedFields(form, base), { branding: { name: "b" } })
	assert.deepEqual(changedFields(base, base), {})
	const newer = { branding: { name: "x", tagline: "newer" }, access: { quota: 5 } }
	assert.deepEqual(keepEdits(form, base, newer), { branding: { name: "b", tagline: "newer" }, access: { quota: 5 } })
	// Typed while a save was on its way: it survives the answer.
	const typed = { branding: { name: "b", tagline: "typing" }, access: { quota: 0 } }
	assert.deepEqual(keepEdits(typed, form, form).branding, { name: "b", tagline: "typing" })
})
test("expiry dates that cannot work are explained instead of sent", () => {
	const now = Date.parse("2026-12-29T12:00:00Z")
	assert.equal(expiryFrom("", true, now), null)
	assert.equal(expiryFrom("2027-01-01T10:00", true, now), new Date("2027-01-01T10:00").toISOString())
	assert.throws(() => expiryFrom("20271-01-01T10:00", false, now), /Check the year/)
	assert.throws(() => expiryFrom("2020-01-01T10:00", true, now), /already passed/)
	// Saving something else about a key that ran out is fine.
	assert.ok(expiryFrom("2020-01-01T10:00", false, now))
})
test("moving a channel changes its place by exactly one, ties and zero included", () => {
	const after = (priorities: number[], index: number, by: -1 | 1) => {
		const rows = priorities.map((priority, id) => ({ _id: String(id), priority }))
		const patches = new Map(moveByOne(rows, index, by).map((row) => [row._id, row.priority]))
		assert.ok([...patches.values()].every((value) => value >= 0 && Number.isInteger(value)))
		const next = rows.map((row) => ({ _id: row._id, priority: patches.get(row._id) ?? row.priority }))
		// Not stable on purpose: equal numbers may come back in any order.
		return next.sort((left, right) => right.priority - left.priority || right._id.localeCompare(left._id)).map((row) => row._id + ":" + row.priority)
	}
	assert.deepEqual(after([100, 90, 80], 1, -1), ["1:100", "0:90", "2:80"])
	assert.deepEqual(after([100, 90, 80], 1, 1), ["0:100", "2:90", "1:80"])
	assert.deepEqual(after([201, 200, 200], 2, -1), ["0:202", "2:201", "1:200"])
	assert.deepEqual(after([5, 5, 5], 2, -1).slice(1), ["2:6", "1:5"])
	assert.deepEqual(after([0, 0], 0, 1), ["1:1", "0:0"])
	assert.deepEqual(after([5, 5, 5], 0, 1), ["1:7", "0:6", "2:5"])
	// A tie nobody touched stays a tie.
	assert.deepEqual(after([10, 10, 9, 9], 3, -1).map((row) => row.split(":")[1]), ["11", "11", "10", "9"])
	assert.deepEqual(after([3, 2], 0, -1), ["0:3", "1:2"])
})
test("copied cURL is shell-escaped and uses a key placeholder only", () => {
	const text = curlExample("https://gateway.example/ignored", {
		model: "example",
		messages: [{ role: "user", content: "It's a test" }],
	})
	assert.ok(text.includes("Authorization: Bearer $FEMBOY_API_KEY"))
	assert.ok(text.includes("It'\\''s a test"))
	assert.ok(text.includes("https://gateway.example/v1/chat/completions"))
	assert.ok(!text.includes("/ignored"))
})
test("playground rejects oversized streamed responses and cancels reading", async () => {
	let cancelled = false
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(10))
				controller.enqueue(new Uint8Array(10))
			},
			cancel() {
				cancelled = true
			},
		}),
	)
	await assert.rejects(readBoundedResponse(response, 12), /display limit/)
	assert.equal(cancelled, true)
})
test("playground decoding handles split UTF-8 and empty bodies", async () => {
	const bytes = new TextEncoder().encode("Hi 👋")
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(bytes.slice(0, 5))
				controller.enqueue(bytes.slice(5))
				controller.close()
			},
		}),
	)
	assert.equal(await readBoundedResponse(response), "Hi 👋")
	assert.equal(await readBoundedResponse(new Response(null)), "")
})
test("playground treats model output as text, never markup", () => {
	assert.equal(
		responseMessage({
			choices: [{ message: { content: "<script>not HTML</script>" } }],
		}),
		"<script>not HTML</script>",
	)
	assert.equal(
		responseMessage({ error: { message: "Quota exhausted" } }),
		"Quota exhausted",
	)
	assert.match(responseMessage({ choices: [] }), /JSON tab/)
	assert.equal(responseMessage(null), "")
})
