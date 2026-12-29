"use client"

import { useCallback, useEffect, useId, useRef, useState } from "react"
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react"
import { useSearchParams } from "next/navigation"

import { api, messageOf } from "./api.ts"
import { CopyButton } from "../components/interface.tsx"
import { Cat } from "../components/cats.tsx"
import type { CatColor } from "../components/cats.tsx"
import { SoftImage, SoftSpot } from "../components/depth.tsx"
import type { SpotName } from "../components/spots.tsx"
import { preference } from "../components/preferences.tsx"
import { CircleAlert, CircleCheck, Info, RefreshCw, Search, ChevronLeft, ChevronRight, X } from "lucide-react"

/* ------------------------------------------------------------- formatting */

export function formatNumber(value: unknown): string {
	const num = typeof value === "number" ? value : Number(value ?? 0)
	if (!Number.isFinite(num)) return "0"
	if (preference("numbers") === "compact" && Math.abs(num) >= 1000) {
		return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(num)
	}
	return num.toLocaleString("en-US")
}

export function formatUsd(value: unknown): string {
	const num = typeof value === "number" ? value : Number(value ?? 0)
	if (!Number.isFinite(num)) return "$0.00"
	if (num !== 0 && Math.abs(num) < 0.01) return (num < 0 ? "-" : "") + "<$0.01"
	return (num < 0 ? "-$" : "$") + Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Quota units as dollars; the exact unit count stays one hover away. */
export function Money({ quota, per }: { quota: number; per: number }) {
	return <span title={quota.toLocaleString("en-US") + " quota units"}>{formatUsd(quotaToUsd(quota, per))}</span>
}

export function formatPercent(part: number, whole: number): string {
	if (!whole) return "0%"
	return ((part / whole) * 100).toFixed(2) + "%"
}

export function formatDate(value: unknown): string {
	if (!value) return "\u2014"
	const date = new Date(String(value))
	if (Number.isNaN(date.getTime())) return String(value)
	const mode = preference("dates")
	if (mode === "utc") return date.toISOString().replace("T", " ").slice(0, 19) + " UTC"
	if (mode === "relative") {
		const seconds = Math.round((date.getTime() - Date.now()) / 1000)
		const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
			["year", 31_536_000], ["month", 2_592_000], ["week", 604_800],
			["day", 86_400], ["hour", 3_600], ["minute", 60], ["second", 1],
		]
		const [unit, size] = units.find(([, span]) => Math.abs(seconds) >= span) ?? ["second", 1]
		return new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(Math.round(seconds / size), unit)
	}
	return date.toLocaleString(undefined, {
		month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
		...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
	})
}

/** The same, without the time, for columns where the day is enough. */
export function formatDay(value: unknown): string {
	const date = new Date(String(value ?? ""))
	if (!value || Number.isNaN(date.getTime())) return "\u2014"
	const mode = preference("dates")
	if (mode === "relative") return formatDate(value)
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", ...(mode === "utc" ? { timeZone: "UTC" } : {}) })
}

export function quotaToUsd(quota: number, quotaPerUnit: number): number {
	if (!quotaPerUnit) return 0
	return quota / quotaPerUnit
}

/* ------------------------------------------------------------------ pieces */

export function Panel(props: {
	title?: string
	note?: string
	actions?: ReactNode
	children: ReactNode
}) {
	const hasHead = Boolean(props.title || props.note || props.actions)
	return (
		<div className="panel">
			{hasHead ? (
				<div className="panel-head">
					{props.title ? (
						<h2 className="panel-title">{props.title}</h2>
					) : null}
					{props.note ? <span className="panel-note">{props.note}</span> : null}
					{props.actions}
				</div>
			) : null}
			<div className="panel-body">{props.children}</div>
		</div>
	)
}

export function StatCard(props: {
	label: string
	value: ReactNode
	sub?: ReactNode
}) {
	return (
		<div className="card" data-tilt="7">
			<div className="card-label">{props.label}</div>
			<div className="card-value">{props.value}</div>
			{props.sub ? <div className="card-sub">{props.sub}</div> : null}
		</div>
	)
}

export type Tone = "ok" | "warn" | "bad" | "info" | "idle"

export function Pill(props: {
	tone: Tone
	children: ReactNode
	dot?: boolean
	/** The usual answer in a long list: coloured text, so that only the exceptions stand up. */
	quiet?: boolean
}) {
	return (
		<span className={"pill pill-" + props.tone + (props.quiet ? " pill-quiet" : "")}>
			{props.dot ? <span className="dot" /> : null}
			{props.children}
		</span>
	)
}

export function statusTone(status: unknown): Tone {
	const value = String(status ?? "").toLowerCase()
	if (value === "enabled" || value === "healthy" || value === "unused")
		return "ok"
	if (value === "disabled" || value === "deleted") return "bad"
	if (value === "used") return "idle"
	return "info"
}

export function httpTone(status: unknown): Tone {
	const code = Number(status ?? 0)
	if (code >= 200 && code < 300) return "ok"
	if (code === 429) return "warn"
	if (code >= 400) return "bad"
	return "idle"
}

export function Callout(props: {
	tone: "ok" | "warn" | "bad" | "info"
	children: ReactNode
	onDismiss?: () => void
}) {
	const Icon = props.tone === "ok" ? CircleCheck : props.tone === "info" ? Info : CircleAlert
	return (
		<div
			className={"callout callout-" + props.tone}
			role={props.tone === "bad" ? "alert" : undefined}
		>
			<Icon className="callout-icon" size={19} aria-hidden="true" />
			<div>{props.children}</div>
			{props.onDismiss ? (
				<button type="button" className="icon-btn callout-close" aria-label="Dismiss" onClick={props.onDismiss}>
					<X size={16} />
				</button>
			) : null}
		</div>
	)
}

export function Empty({
	children,
	spot = "hanger",
	cat = "calico",
}: {
	children: ReactNode
	spot?: SpotName
	cat?: CatColor
}) {
	return (
		<div className="empty">
			<div className="empty-scene" aria-hidden="true">
				<SoftSpot name={spot} />
				<Cat className="cat-in-empty" pose="sit" color={cat} />
			</div>
			{children}
		</div>
	)
}

/** Time-of-day greeting, resolved after mount so it uses the reader's clock. */
export function useGreeting(): string {
	const [greeting, setGreeting] = useState("Hello")
	useEffect(() => {
		const hour = new Date().getHours()
		setGreeting(
			hour >= 5 && hour < 12
				? "Good morning"
				: hour >= 12 && hour < 18
					? "Good afternoon"
					: "Good evening",
		)
	}, [])
	return greeting
}

export function WelcomeBanner(props: {
	eyebrow: string
	title: string
	description: string
	actions?: ReactNode
}) {
	return (
		<section className="welcome" aria-labelledby="welcome-title">
			<div className="welcome-copy">
				<span className="welcome-hand">{props.eyebrow}</span>
				<h1 id="welcome-title">{props.title}</h1>
				<p>{props.description}</p>
				{props.actions ? (
					<div className="welcome-actions">{props.actions}</div>
				) : null}
			</div>
			<div className="welcome-art" aria-hidden="true">
				<SoftImage src="/images/desk.webp" width={1100} height={331} puff={0.5} turn={0.4} eager />
			</div>
		</section>
	)
}

/** Placeholder lines. One shimmer sweeps the block, not one per line. */
export function Loading(props: { rows?: number }) {
	return (
		<div className="loading-block" role="status" aria-label="Loading">
			{Array.from({ length: props.rows ?? 3 }, (_, key) => (
				<div className="skeleton" key={key} />
			))}
		</div>
	)
}

/** `limit` turns the bar red near the end; rankings leave it off. */
export function Bar(props: { value: number; total: number; limit?: boolean }) {
	const ratio = props.total > 0 ? Math.min(1, props.value / props.total) : 0
	// Built as a variable so the JSX stays free of nested braces.
	const fill = { transform: `scaleX(${ratio.toFixed(4)})` }
	return (
		<div className="bar" data-full={(props.limit && ratio >= 0.9) || undefined}>
			<span style={fill} />
		</div>
	)
}

/* A secret the server will never show again. Displayed once, with a copy
 * action, and an explicit warning that reloading loses it. */
export function SecretOnce(props: {
	label: string
	value: string
	onDone: () => void
}) {
	const box = useRef<HTMLDivElement>(null)
	useEffect(() => {
		// It appears above whatever button made it, which can be a long way up.
		box.current?.scrollIntoView({ block: "center" })
	}, [props.value])
	return (
		<div className="section" ref={box}>
			<Callout tone="ok">
				<strong>{props.label}</strong> is shown once. It is stored only as a
				digest, so nobody can display it again, including you.
			</Callout>
			<div className="secret">
				<span>{props.value}</span>
			</div>
			<div className="form-foot">
				<span className="hint">
					Store this key somewhere safe before continuing.
				</span>
				<CopyButton value={props.value} label="Copy key" />
				<button className="btn btn-small" type="button" onClick={props.onDone}>
					I have saved it
				</button>
			</div>
		</div>
	)
}

/* --------------------------------------------------------------- data hook */

export type Resource<T> = {
	data: T | null
	error: string
	loading: boolean
	reload: () => void
}

/**
 * `keep` holds on to the last answer while a different one is on its way, for
 * lists: without it every filter and every page turn emptied the table, and
 * the page jumped up and back.
 */
export function useApi<T>(path: string | null, { keep = false }: { keep?: boolean } = {}): Resource<T> {
	const [state, setState] = useState<{
		path: string | null
		/** What `data` is the answer to. */
		of: string | null
		data: T | null
		error: string
		loading: boolean
	}>({ path: null, of: null, data: null, error: "", loading: false })
	const [nonce, setNonce] = useState(0)
	const reload = useCallback(() => setNonce((value) => value + 1), [])
	useEffect(() => {
		if (!path) {
			setState({ path: null, of: null, data: null, error: "", loading: false })
			return
		}
		const controller = new AbortController()
		setState((current) => ({
			path,
			of: current.of,
			data: keep || current.of === path ? current.data : null,
			error: "",
			loading: true,
		}))
		api
			.get<T>(path, controller.signal)
			.then((data) => {
				if (!controller.signal.aborted)
					setState({ path, of: path, data, error: "", loading: false })
			})
			.catch((cause: unknown) => {
				if (!controller.signal.aborted)
					setState((current) => ({
						path,
						of: current.of,
						// The answer to another question must not stay up as if it were this one's.
						data: current.of === path ? current.data : null,
						error: messageOf(cause),
						loading: false,
					}))
			})
		return () => controller.abort()
	}, [path, nonce, keep])
	return state.path === path
		? { data: state.data, error: state.error, loading: state.loading, reload }
		: { data: keep && path ? state.data : null, error: "", loading: Boolean(path), reload }
}

export type Person = { _id: string; username: string; displayName?: string }

/** Everyone, by name, for the person pickers. The API hands out 200 at a time. */
export function usePeople(): Person[] {
	const [people, setPeople] = useState<Person[]>([])
	useEffect(() => {
		const controller = new AbortController()
		void (async () => {
			const all: Person[] = []
			try {
				for (;;) {
					const body = await api.get<{ users: Person[]; total: number }>(`/api/admin/users?limit=200&skip=${all.length}&sort=name`, controller.signal)
					all.push(...body.users)
					if (controller.signal.aborted) return
					setPeople([...all])
					if (!body.users.length || all.length >= body.total) return
				}
			} catch {
				/* The page works without the picker; its own request says what is wrong. */
			}
		})()
		return () => controller.abort()
	}, [])
	return people
}

/**
 * The options of a person picker. Somebody who is not in the list, a deleted
 * account for example, gets an entry of their own: without it the picker says
 * "Everyone" while the page shows one person.
 */
export function PersonOptions({ people, value, name, full = false }: { people: Person[]; value: string; name?: string; full?: boolean }) {
	return (
		<>
			{value && !people.some((person) => person._id === value) ? <option value={value}>{name ?? "One person"}</option> : null}
			{people.map((person) => <option key={person._id} value={person._id}>{full && person.displayName && person.displayName !== person.username ? `${person.displayName} (${person.username})` : person.username}</option>)}
		</>
	)
}

/** Shows up at the top of a page or a form, which can be a long way above the button that failed. */
export function ErrorNote(props: { message: string; retry?: () => void }) {
	const box = useRef<HTMLDivElement>(null)
	useEffect(() => {
		box.current?.scrollIntoView({ block: "nearest" })
	}, [props.message])
	if (!props.message) return null
	return <div className="error-note" ref={box}><Callout tone="bad">{props.message}{props.retry ? <> <button type="button" className="link-button" onClick={props.retry}>Try again</button></> : null}</Callout></div>
}

export function PageHeader({
	eyebrow,
	title,
	description,
	actions,
}: {
	eyebrow?: string
	title: string
	description: string
	actions?: ReactNode
}) {
	return (
		<div className="page-heading">
			<div>
				{eyebrow ? <span className="eyebrow">{eyebrow}</span> : null}
				<h1>{title}</h1>
				<p>{description}</p>
			</div>
			{actions ? <div className="heading-actions">{actions}</div> : null}
		</div>
	)
}
export function RefreshButton({
	onClick,
	loading = false,
}: {
	onClick: () => void
	loading?: boolean
}) {
	return (
		<button
			type="button"
			className="btn btn-small"
			// Not `disabled`: that takes the focus away from whoever pressed it.
			onClick={() => { if (!loading) onClick() }}
			aria-busy={loading || undefined}
		>
			<RefreshCw size={16} className={loading ? "spin" : ""} />
			Refresh
		</button>
	)
}
export function SearchInput({
	value,
	onChange,
	placeholder = "Search…",
	label = "Search records",
}: {
	value: string
	onChange: (value: string) => void
	placeholder?: string
	label?: string
}) {
	return (
		<label className="search-field">
			<Search size={18} />
			<span className="sr-only">{label}</span>
			<input
				type="search"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				placeholder={placeholder}
			/>
		</label>
	)
}
/** Back and forward under a list. A new page starts at its first row, not its last. */
export function PageSteps({
	page,
	more,
	loading,
	onPage,
	words = ["Previous", "Next"],
}: {
	page: number
	more: boolean
	loading: boolean
	onPage: (page: number) => void
	words?: readonly [string, string]
}) {
	function go(event: MouseEvent<HTMLButtonElement>, to: number) {
		if (loading) return
		onPage(to)
		const list = event.currentTarget.closest(".panel")
		if (list && list.getBoundingClientRect().top < 0) list.scrollIntoView({ block: "start" })
	}
	return (
		<div>
			<button type="button" className="btn btn-small" disabled={page === 0} onClick={(event) => go(event, page - 1)}>
				<ChevronLeft size={16} />
				{words[0]}
			</button>
			<button type="button" className="btn btn-small" disabled={!more} onClick={(event) => go(event, page + 1)}>
				{words[1]}
				<ChevronRight size={16} />
			</button>
		</div>
	)
}

/* --------------------------------------------------------- small helpers */

/** The value, once it has stopped changing. Keeps search off the network. */
export function useSettled<T>(value: T, delay = 280): T {
	const [settled, setSettled] = useState(value)
	useEffect(() => {
		const timer = setTimeout(() => setSettled(value), delay)
		return () => clearTimeout(timer)
	}, [value, delay])
	return settled
}

/**
 * State seeded from ?name=, and re-seeded when a link changes it. Changing it
 * here drops ?name= from the address: it no longer describes the page, and with
 * it still there, following the same link again would change nothing.
 */
export function useParam(name: string, fallback = ""): [string, (value: string) => void] {
	const given = useSearchParams()?.get(name) ?? fallback
	const [value, setValue] = useState(given)
	const dropped = useRef(false)
	useEffect(() => {
		if (dropped.current) dropped.current = false
		else setValue(given)
	}, [given])
	const change = useCallback((next: string) => {
		setValue(next)
		const url = new URL(window.location.href)
		if (!url.searchParams.has(name)) return
		// Only a value other than the fallback makes `given` change below.
		dropped.current = url.searchParams.get(name) !== fallback
		url.searchParams.delete(name)
		history.replaceState(null, "", url.pathname + url.search)
	}, [name, fallback])
	return [value, change]
}

/** Builds "/path?a=1" from the values that are set. */
export function withQuery(path: string, query: Record<string, string | number | undefined>): string {
	const params = new URLSearchParams()
	for (const [name, value] of Object.entries(query))
		if (value !== undefined && value !== "" && value !== "all") params.set(name, String(value))
	const text = params.toString()
	return text ? path + "?" + text : path
}

export function splitList(value: string): string[] {
	return [...new Set(value.split(/[\n,]/).map((part) => part.trim()).filter(Boolean))]
}

/** Counts up once when a number first appears; later changes just swap. */
export function CountUp({ value, format }: { value: number; format: (value: number) => string }) {
	const ref = useRef<HTMLSpanElement>(null)
	const seen = useRef(false)
	const latest = useRef(value)
	latest.current = value
	useEffect(() => {
		const node = ref.current
		if (!node || seen.current) return
		seen.current = true
		const root = document.documentElement.dataset
		if (!value || root.lite === "on" || root.motion === "reduced" || matchMedia("(prefers-reduced-motion: reduce)").matches) return
		const started = performance.now()
		let frame = 0
		const step = (now: number) => {
			const t = Math.min(1, (now - started) / 650)
			node.textContent = format(t === 1 ? latest.current : Math.round(latest.current * (1 - (1 - t) ** 3)))
			if (t < 1) frame = requestAnimationFrame(step)
		}
		frame = requestAnimationFrame(step)
		return () => {
			cancelAnimationFrame(frame)
			node.textContent = format(latest.current)
		}
		// Runs for the first value only.
	}, [])
	return <span ref={ref}>{format(value)}</span>
}

/* ---------------------------------------------------------------- controls */

export function Switch(props: {
	checked: boolean
	onChange: (value: boolean) => void
	label: string
	hint?: string
	disabled?: boolean
	/** Hide the text and keep it for screen readers (table rows). */
	bare?: boolean
}) {
	return (
		<label className={"site-toggle" + (props.bare ? " site-toggle-bare" : "")}>
			<input
				type="checkbox"
				role="switch"
				checked={props.checked}
				disabled={props.disabled}
				onChange={(event) => props.onChange(event.target.checked)}
			/>
			<span className="site-toggle-track" aria-hidden="true" />
			<span className={props.bare ? "sr-only" : undefined}>
				<strong>{props.label}</strong>
				{props.hint ? <small>{props.hint}</small> : null}
			</span>
		</label>
	)
}

export function Segmented<T extends string>(props: {
	label: string
	value: T
	options: ReadonlyArray<readonly [T, string]>
	onChange: (value: T) => void
}) {
	return (
		<div className="segmented" role="group" aria-label={props.label}>
			{props.options.map(([value, label]) => (
				<button
					key={value}
					type="button"
					className={props.value === value ? "active" : ""}
					aria-pressed={props.value === value}
					onClick={() => props.onChange(value)}
				>
					{label}
				</button>
			))}
		</div>
	)
}

/**
 * An amount of quota, typed as dollars or as raw units. The parent always
 * holds whole units, so switching the display never changes what is saved.
 */
export function AmountField(props: {
	label: string
	units: number | null
	onChange: (units: number | null) => void
	per: number
	hint?: ReactNode
	required?: boolean
	disabled?: boolean
	presets?: number[]
	autoFocus?: boolean
}) {
	const id = useId()
	const [mode, setMode] = useState<"usd" | "units">("usd")
	const show = (units: number | null, as: "usd" | "units") =>
		units === null ? "" : as === "units" ? String(units) : String(Number((units / props.per).toFixed(6)))
	const [text, setText] = useState(() => show(props.units, "usd"))
	const sent = useRef(props.units)
	useEffect(() => {
		// Only follow changes that came from outside this field.
		if (props.units === sent.current) return
		// Emptied here and kept as zero by the parent: writing that zero back
		// put it in front of whatever was typed next.
		if (!props.units && sent.current === null) return
		sent.current = props.units
		setText(show(props.units, mode))
	}, [props.units])
	function update(value: string, as = mode) {
		setText(value)
		const number = Number(value)
		const units = value.trim() === "" || !Number.isFinite(number) || number < 0 ? null : Math.round(as === "usd" ? number * props.per : number)
		sent.current = units
		props.onChange(units)
	}
	return (
		<div className="field">
			<label htmlFor={id}>{props.label}</label>
			<div className="amount">
				<span className="amount-sign" aria-hidden="true">{mode === "usd" ? "$" : "#"}</span>
				<input
					id={id}
					type="number"
					inputMode="decimal"
					min={0}
					// Beyond this a balance cannot be counted exactly, and the server refuses it.
					max={mode === "usd" ? Math.floor(Number.MAX_SAFE_INTEGER / props.per) : Number.MAX_SAFE_INTEGER}
					step={mode === "usd" ? "any" : 1}
					value={text}
					required={props.required}
					disabled={props.disabled}
					data-autofocus={props.autoFocus || undefined}
					placeholder="0"
					onChange={(event) => update(event.target.value)}
				/>
				<button
					type="button"
					className="amount-mode"
					disabled={props.disabled}
					onClick={() => {
						const next = mode === "usd" ? "units" : "usd"
						setMode(next)
						setText(show(sent.current, next))
					}}
				>
					{mode === "usd" ? "dollars" : "units"}
				</button>
			</div>
			{props.presets ? (
				<div className="amount-presets">
					{props.presets.map((usd) => (
						<button
							key={usd}
							type="button"
							className="pref-choice"
							disabled={props.disabled}
							onClick={() => {
								setMode("usd")
								update(String(usd), "usd")
							}}
						>
							${usd}
						</button>
					))}
				</div>
			) : null}
			{props.hint ? <span className="hint">{props.hint}</span> : null}
		</div>
	)
}

/** First few names, then a count; the rest are in the tooltip. */
export function Chips({ items, empty, max = 3 }: { items: string[]; empty: string; max?: number }) {
	if (!items.length) return <span className="hint">{empty}</span>
	const rest = items.slice(max)
	return (
		<span className="chips">
			{items.slice(0, max).map((item) => <code className="chip" key={item}>{item}</code>)}
			{rest.length ? <span className="chip chip-more" title={rest.join(", ")}>+{rest.length}</span> : null}
		</span>
	)
}

/* ------------------------------------------------------------------- table */

export type Column<T> = {
	key: string
	label: string
	render: (row: T) => ReactNode
	num?: boolean
	/** Drop the caption on phones, where the content explains itself. */
	plain?: boolean
}

/**
 * A table on wide screens and a stack of cards on phones, from one markup.
 * Clicking a row opens it; the first cell also holds a real button, so the
 * keyboard and screen readers get the same way in.
 */
export function DataTable<T>(props: {
	label: string
	columns: Array<Column<T>>
	rows: T[]
	rowKey: (row: T) => string
	onOpen?: (row: T) => void
	openLabel?: (row: T) => string
	selected?: ReadonlySet<string>
	onSelect?: (next: Set<string>) => void
	selectable?: (row: T) => boolean
	/** Rows that are out of use: switched off, expired, deleted. They lie lower than the rest. */
	resting?: (row: T) => boolean
	busy?: boolean
}) {
	const { selected, onSelect } = props
	const can = props.rows.filter((row) => props.selectable?.(row) ?? true).map(props.rowKey)
	const all = can.length > 0 && can.every((key) => selected?.has(key))
	function toggle(keys: string[], on: boolean) {
		const next = new Set(selected)
		for (const key of keys) on ? next.add(key) : next.delete(key)
		onSelect?.(next)
	}
	return (
		<div className="data-wrap" role="region" tabIndex={0} aria-label={props.label} aria-busy={props.busy || undefined}>
			<table className="data-table">
				<thead>
					<tr>
						{onSelect ? (
							<th className="pick">
								<label><input type="checkbox" aria-label="Select every row on this page" checked={all} disabled={!can.length} onChange={(event) => toggle(can, event.target.checked)} /></label>
							</th>
						) : null}
						{props.columns.map((column) => (
							<th key={column.key} className={column.num ? "num" : undefined}>{column.label || <span className="sr-only">Actions</span>}</th>
						))}
					</tr>
				</thead>
				<tbody>
					{props.rows.map((row, index) => {
						const key = props.rowKey(row)
						return (
							<tr
								key={key}
								className={props.onOpen ? "openable" : undefined}
								data-selected={selected?.has(key) || undefined}
								data-resting={props.resting?.(row) || undefined}
								style={{ ["--row" as string]: Math.min(index, 12) }}
								onClick={props.onOpen ? (event) => {
									if ((event.target as Element).closest("a,button,input,select,label")) return
									if (window.getSelection()?.toString()) return
									props.onOpen?.(row)
								} : undefined}
							>
								{onSelect ? (
									<td className="pick">
										<label><input type="checkbox" aria-label={"Select " + (props.openLabel?.(row) ?? key)} checked={selected?.has(key) ?? false} disabled={!can.includes(key)} onChange={(event) => toggle([key], event.target.checked)} /></label>
									</td>
								) : null}
								{props.columns.map((column, position) => (
									<td key={column.key} className={column.num ? "num" : undefined} data-label={column.plain || position === 0 ? undefined : column.label || undefined}>
										{position === 0 && props.onOpen ? (
											<button type="button" className="row-open" onClick={() => props.onOpen?.(row)} aria-label={props.openLabel ? "Open " + props.openLabel(row) : undefined}>
												{column.render(row)}
											</button>
										) : column.render(row)}
									</td>
								))}
							</tr>
						)
					})}
				</tbody>
			</table>
		</div>
	)
}

/** "51-100 of 230", with the buttons only when there is somewhere to go. */
export function Pager(props: { page: number; size: number; total: number; loading: boolean; onPage: (page: number) => void; noun?: string }) {
	const { page, size, total } = props
	const last = Math.max(0, Math.ceil(total / size) - 1)
	useEffect(() => {
		// The last row of the last page was deleted: show the page before it
		// instead of an empty list with no way back.
		if (!props.loading && page > last) props.onPage(last)
	}, [page, last, props.loading])
	const from = total ? page * size + 1 : 0
	const to = Math.min(total, (page + 1) * size)
	return (
		<div className="pagination">
			<span className="hint">
				{total > size ? `${formatNumber(from)}–${formatNumber(to)} of ` : ""}
				{formatNumber(total)} {props.noun ?? "records"}
			</span>
			{total > size ? <PageSteps page={page} more={to < total} loading={props.loading} onPage={props.onPage} /> : null}
		</div>
	)
}

/* ------------------------------------------------------------------- chart */

export type Day = { day: string; requests: number; errors: number; quota: number; tokens: number }

const METRICS = [["requests", "Requests"], ["spend", "Spend"], ["tokens", "Tokens"]] as const
type Metric = (typeof METRICS)[number][0]

/** A round top value whose half is round too; for `whole` things the half is never a fraction. */
export function niceTop(max: number, whole = false): number {
	if (max <= 0) return whole ? 2 : 1
	const power = 10 ** Math.floor(Math.log10(max))
	for (const step of [1, 2, 3, 4, 5, 6, 8, 10])
		if (step * power >= max && (!whole || (step * power) % 2 === 0)) return step * power
	return 10 * power
}

/**
 * One block per UTC day, standing on a shelf.
 *
 * The blocks are real boxes: a front, a lit top and a shaded side, each its own
 * plane in space. The camera is oblique, which is to say the depth axis is
 * sheared up and to the right and nothing else moves, so every front keeps its
 * true width and height and its top edge meets the grid at exactly the value.
 * Blocks only ever change by transform, so a metric switch never causes layout.
 *
 * The plot is a slider over the days: arrow keys, a finger or the pointer pick
 * one, and what it holds is read out above. The table underneath has it all.
 */
export function DayChart({ days, per }: { days: Day[]; per: number }) {
	const [metric, setMetric] = useState<Metric>("requests")
	const [active, setActive] = useState<number | null>(null)
	const read = (day: Day) => (metric === "requests" ? day.requests : metric === "tokens" ? day.tokens : quotaToUsd(day.quota, per))
	const text = (value: number) => (metric === "spend" ? formatUsd(value) : new Intl.NumberFormat("en-US", { notation: value >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(value))
	const top = niceTop(Math.max(0, ...days.map(read)), metric !== "spend")
	// Half of $0.05 is not $0.03: a mark on the scale shows every digit it has.
	const mark = (value: number) => (metric === "spend" ? "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 5 }) : text(value))
	const short = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
	const last = days.length - 1
	// Another month can be shorter than the day that was picked.
	const picked = active === null || active > last ? null : active
	const shown = picked === null ? null : days[picked]
	const every = days.length > 16 ? 5 : days.length > 8 ? 3 : 1
	const figures = (day: Day) => `${formatNumber(day.requests)} ${day.requests === 1 ? "request" : "requests"} · ${formatUsd(quotaToUsd(day.quota, per))} · ${formatNumber(day.tokens)} tokens${day.errors ? ` · ${formatNumber(day.errors)} failed` : ""}`

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		const from = picked ?? last + 1
		const to = { ArrowLeft: from - 1, ArrowDown: from - 1, ArrowRight: picked === null ? last : from + 1, ArrowUp: picked === null ? last : from + 1, Home: 0, End: last }[event.key]
		if (event.key === "Escape" && picked !== null) {
			event.stopPropagation()
			setActive(null)
		}
		if (to === undefined) return
		event.preventDefault()
		setActive(Math.min(last, Math.max(0, to)))
	}
	/** One listener for the row of days, so a finger can also slide along it. */
	function onPoint(event: PointerEvent<HTMLDivElement>) {
		const box = event.currentTarget.getBoundingClientRect()
		const index = Math.floor(((event.clientX - box.left) / box.width) * days.length)
		setActive(Math.min(last, Math.max(0, index)))
	}
	return (
		<div className="day-chart">
			<div className="day-chart-head">
				<Segmented label="Chart measure" value={metric} options={METRICS} onChange={setMetric} />
				<p className="day-chart-read">
					{shown ? <><strong>{short(shown.day)}</strong> {figures(shown)}</> : "Pick a day to see its figures"}
				</p>
			</div>
			<div
				className="day-chart-plot"
				role="slider"
				tabIndex={0}
				aria-label="Day"
				aria-valuemin={1}
				aria-valuemax={days.length}
				aria-valuenow={(picked ?? last) + 1}
				aria-valuetext={shown ? `${short(shown.day)}: ${figures(shown)}` : "No day picked"}
				data-picking={shown ? "" : undefined}
				onKeyDown={onKeyDown}
				onBlur={() => setActive(null)}
				onPointerLeave={(event) => { if (event.pointerType === "mouse") setActive(null) }}
			>
				<div className="day-chart-grid" aria-hidden="true">
					{[top, top / 2, 0].map((value) => <span key={value}><i>{mark(value)}</i></span>)}
				</div>
				<div className="day-chart-bars" style={{ ["--days" as string]: days.length }} onPointerMove={onPoint} onPointerDown={onPoint}>
					<div className="day-chart-stage" aria-hidden="true">
						<span className="day-chart-shelf" />
						{days.map((day, index) => {
							const value = read(day)
							return (
								<span
									key={day.day}
									className="day-chart-block"
									data-active={picked === index || undefined}
									data-zero={value === 0 || undefined}
									style={{ ["--size" as string]: (value / top).toFixed(4), ["--i" as string]: index }}
								>
									<b className="day-chart-side" />
									<b className="day-chart-top" />
									<b className="day-chart-front" />
								</span>
							)
						})}
					</div>
					{shown && picked !== null ? (
						<span className="day-chart-tag" aria-hidden="true" style={{ ["--size" as string]: (read(shown) / top).toFixed(4), ["--i" as string]: picked, ["--along" as string]: last ? (picked / last).toFixed(3) : 0.5 }}>{text(read(shown))}</span>
					) : null}
					<div className="day-chart-days" aria-hidden="true">
						{days.map((day, index) => <i key={day.day} data-active={picked === index || undefined}>{index % every === 0 ? Number(day.day.slice(8)) : ""}</i>)}
					</div>
				</div>
			</div>
			<table className="sr-only">
				<caption>Usage per UTC day</caption>
				<thead><tr><th>Day</th><th>Requests</th><th>Failed</th><th>Spend</th><th>Tokens</th></tr></thead>
				<tbody>{days.map((day) => <tr key={day.day}><td>{day.day}</td><td>{day.requests}</td><td>{day.errors}</td><td>{formatUsd(quotaToUsd(day.quota, per))}</td><td>{day.tokens}</td></tr>)}</tbody>
			</table>
		</div>
	)
}

/** Ranked amounts with a bar behind each, for "who and what costs most". */
export function RankList({ items, empty }: { items: Array<{ id: string; label: ReactNode; value: number; text: ReactNode; sub?: string; href?: string }>; empty: ReactNode }) {
	const top = Math.max(...items.map((item) => item.value), 0)
	if (!items.length) return <div className="rank-empty hint">{empty}</div>
	return (
		<ol className="rank-list">
			{items.map((item) => (
				<li key={item.id}>
					<div>
						<span className="rank-label">{item.label}</span>
						<span className="rank-value">{item.text}</span>
					</div>
					<Bar value={item.value} total={top} />
					{item.sub ? <span className="hint">{item.sub}</span> : null}
				</li>
			))}
		</ol>
	)
}
