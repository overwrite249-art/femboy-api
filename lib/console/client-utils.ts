/** Browser-only presentation helpers; never pass credentials to exports. */
export function matchesSearch(query: string, ...values: unknown[]): boolean {
	const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
	const haystack = values
		.map((value) =>
			Array.isArray(value) ? value.join(" ") : String(value ?? ""),
		)
		.join(" ")
		.toLowerCase()
	return terms.every((term) => haystack.includes(term))
}

export function csvCell(value: unknown): string {
	let text = String(value ?? "")
	// Spreadsheet programs can execute formulas after whitespace/control prefixes.
	if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text))
		text = "'" + text
	return '"' + text.replaceAll('"', '""') + '"'
}
export function toCsv(headers: string[], rows: unknown[][]): string {
	return (
		[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") +
		"\r\n"
	)
}
export function downloadCsv(
	filename: string,
	headers: string[],
	rows: unknown[][],
): void {
	const url = URL.createObjectURL(
		new Blob(["\ufeff", toCsv(headers, rows)], {
			type: "text/csv;charset=utf-8",
		}),
	)
	const link = document.createElement("a")
	link.href = url
	link.download = filename.replace(/[^a-zA-Z0-9._-]/g, "_")
	document.body.append(link)
	link.click()
	link.remove()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function monthBucket(value: string): string {
	return /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value.replace("-", "") : ""
}
export function utcMonth(): string {
	return new Date().toISOString().slice(0, 7)
}
export function tokenState(
	token: { status: string; expiresAt?: string | null },
	now = Date.now(),
): string {
	if (
		token.status === "enabled" &&
		token.expiresAt &&
		new Date(token.expiresAt).getTime() <= now
	)
		return "expired"
	return token.status
}
/**
 * What to call a key's state. The hourly job turns expired keys off, so the
 * switch alone would call a key that ran out "off, until" a day in the past.
 */
export function keyState(
	token: { status: string; expiresAt?: string | null },
	now = Date.now(),
): "on" | "off" | "expired" {
	if (token.expiresAt && new Date(token.expiresAt).getTime() <= now) return "expired"
	return token.status === "enabled" ? "on" : "off"
}
/** Copied examples always use an environment variable, never the entered key. */
export function curlExample(origin: string, body: object): string {
	const safeOrigin = new URL(origin).origin
	const escaped = JSON.stringify(body, null, 2).replaceAll("'", "'\\''")
	return `curl '${safeOrigin}/v1/chat/completions' \\\n  -H "Authorization: Bearer $FEMBOY_API_KEY" \\\n  -H 'Content-Type: application/json' \\\n  -d '${escaped}'`
}

type Sections<T> = { [S in keyof T]: Record<string, unknown> }

/** Only the fields that differ from what was loaded, grouped by section. */
export function changedFields<T extends Sections<T>>(form: T, base: T): { [S in keyof T]?: Partial<T[S]> } {
	const out: { [S in keyof T]?: Partial<T[S]> } = {}
	for (const section of Object.keys(form) as Array<keyof T>) {
		const changed = Object.entries(form[section]).filter(([field, value]) => value !== base[section][field])
		if (changed.length) out[section] = Object.fromEntries(changed) as Partial<T[typeof section]>
	}
	return out
}

/** Newer values from the server underneath edits that are not saved yet. */
export function keepEdits<T extends Sections<T>>(form: T, base: T, next: T): T {
	const edits = changedFields(form, base)
	const out = { ...next }
	for (const section of Object.keys(edits) as Array<keyof T>) out[section] = { ...next[section], ...edits[section] }
	return out
}

/**
 * A datetime-local value as an ISO time, or null when it is empty. Browsers
 * let people type a six-digit year, which no date can hold; for something new,
 * a moment that has passed is a slip too (it would never work).
 */
export function expiryFrom(local: string, isNew: boolean, now = Date.now()): string | null {
	if (!local) return null
	const time = new Date(local).getTime()
	if (Number.isNaN(time)) throw new Error("That date cannot be read. Check the year.")
	if (isNew && time <= now) throw new Error("That time has already passed. Pick a later one.")
	return new Date(time).toISOString()
}

/**
 * The priorities to save so that one channel moves exactly one place. Two
 * different numbers trade places. Equal ones have to be told apart, and the
 * channels above make room only if there is none.
 */
export function moveByOne(rows: Array<{ _id: string; priority: number }>, index: number, by: -1 | 1): Array<{ _id: string; priority: number }> {
	const moved = rows[index], other = rows[index + by]
	if (!moved || !other) return []
	const next = rows.map((row) => ({ ...row }))
	next[index + by] = { _id: moved._id, priority: other.priority }
	next[index] = { _id: other._id, priority: moved.priority }
	const before = new Map(rows.map((row) => [row._id, row.priority]))
	const at = index + by
	for (let i = Math.min(at, next.length - 2); i >= 0; i -= 1) {
		const row = next[i], below = next[i + 1]
		const apart = i === at || i + 1 === at || before.get(row._id) !== before.get(below._id)
		row.priority = Math.max(row.priority, below.priority + (apart ? 1 : 0))
	}
	return next.filter((row) => row.priority !== before.get(row._id)).map(({ _id, priority }) => ({ _id, priority }))
}
