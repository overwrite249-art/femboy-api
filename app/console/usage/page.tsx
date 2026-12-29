"use client"
import { useEffect, useState } from "react"
import Link from "next/link"
import { ChevronLeft, ChevronRight, Download } from "lucide-react"
import { CopyButton, Dialog, useToast } from "../../components/interface.tsx"
import { downloadCsv, monthBucket, utcMonth } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import {
	CountUp,
	DataTable,
	DayChart,
	Empty,
	ErrorNote,
	Loading,
	Money,
	PageHeader,
	PageSteps,
	Panel,
	PersonOptions,
	Pill,
	RankList,
	RefreshButton,
	SearchInput,
	Segmented,
	StatCard,
	formatDate,
	formatNumber,
	formatPercent,
	formatUsd,
	httpTone,
	quotaToUsd,
	useApi,
	useParam,
	usePeople,
	useSettled,
	withQuery,
} from "../ui.tsx"
import type { Day } from "../ui.tsx"

type Summary = {
	requests: number
	errors: number
	quota: number
	usd: number
	promptTokens: number
	completionTokens: number
	topModels: { model: string; requests: number; quota: number }[]
	topUsers: { id: string; name?: string; requests: number; quota: number }[]
	daily: Day[]
}
type Row = {
	requestId: string
	userId: string
	tokenId?: string
	model?: string
	billedModel?: string
	mappedModel?: string
	channelId?: string
	endpoint?: string
	stream?: boolean
	promptTokens?: number
	completionTokens?: number
	cachedTokens?: number
	quota?: number
	elapsedMs?: number
	firstByteMs?: number
	retries?: number
	httpStatus?: number
	status?: string
	errorCode?: string
	createdAt?: string
}
type Page = { usage: Row[]; users: Record<string, string>; channels: Record<string, string>; quotaPerUnit: number }
const SIZE = 50
const EXPORT_LIMIT = 5_000
const HINTS: Record<string, string> = {
	upstream_error: "The provider answered with an error. Test the channel, then check the provider's status page.",
	upstream_timeout: "The provider took too long to answer.",
	upstream_unreachable: "The provider could not be reached. Check the channel's base URL.",
	stream_idle_timeout: "The answer stopped halfway and nothing more arrived.",
	no_channel_available: "No channel that is on serves this model for this person's group.",
	all_channels_failed: "Every channel that could take it was tried and failed.",
	insufficient_quota: "The balance, or the key's own limit, ran out.",
	rate_limit_exceeded: "Too many requests in a minute. Raise the person's limit, or slow the app down.",
	tpm_limit_exceeded: "Too many tokens in a minute. Raise the person's limit, or slow the app down.",
	model_not_allowed: "The key is restricted to other models.",
	ssrf_blocked: "The channel points at an address on a private network, which is refused.",
}

/** "2026-12" and -1 to "2026-11". */
function monthsFrom(month: string, by: number): string {
	const [year, number] = month.split("-").map(Number)
	return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7)
}
const monthName = (month: string) => new Date(month + "-01T00:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })
/** Two years back; the arrow goes further, and what it reaches is listed too. */
function monthChoices(chosen: string): string[] {
	const now = utcMonth()
	const list = Array.from({ length: 24 }, (_, index) => monthsFrom(now, -index))
	return list.includes(chosen) ? list : [...list, chosen]
}

export default function UsagePage() {
	const [month, setMonth] = useState(utcMonth)
	const [status, setStatus] = useParam("status", "all")
	const [user, setUser] = useParam("user")
	const [token, setToken] = useParam("token")
	const [channel, setChannel] = useState("")
	const [query, setQuery] = useState("")
	const [page, setPage] = useState(0)
	const [detail, setDetail] = useState<Row | null>(null)
	const [exporting, setExporting] = useState(0)
	const [error, setError] = useState("")
	const notify = useToast()
	const search = useSettled(query).trim()
	const bucket = monthBucket(month)
	useEffect(() => setPage(0), [month, status, user, token, channel, search])
	// A request id looks nothing like a model name, so one box can find both.
	const byId = /^(req_|[0-9a-f]{16,})/i.test(search)
	const filter = { bucket, status, userId: user, tokenId: token, channelId: channel, model: byId ? "" : search, requestId: byId ? search : "" }
	const summary = useApi<{ summary: Summary; quotaPerUnit: number }>(bucket ? "/api/admin/usage/summary?bucket=" + bucket : null)
	const log = useApi<Page>(bucket ? withQuery("/api/admin/usage", { ...filter, limit: SIZE + 1, skip: page * SIZE }) : null, { keep: true })
	const people = usePeople()
	const channels = useApi<{ channels: { _id: string; name: string }[] }>("/api/admin/channels?limit=200")
	const data = summary.data?.summary
	const per = summary.data?.quotaPerUnit ?? log.data?.quotaPerUnit ?? 500_000
	const loaded = log.data?.usage ?? []
	const rows = loaded.slice(0, SIZE)
	const more = loaded.length > SIZE
	const filtered = Boolean(search || user || token || channel || status !== "all")

	function step(by: number) {
		const next = monthsFrom(month, by)
		if (next <= utcMonth()) setMonth(next)
	}
	async function exportAll() {
		if (exporting) return
		setError("")
		setExporting(1)
		try {
			// Requests that come in meanwhile push the rest along by as many places,
			// so the same one can be on two pages.
			const found = new Map<string, Row>()
			const users: Record<string, string> = {}, names: Record<string, string> = {}
			for (let skip = 0; skip < EXPORT_LIMIT; skip += 200) {
				const body = await api.get<Page>(withQuery("/api/admin/usage", { ...filter, limit: 200, skip }))
				for (const row of body.usage) found.set(row.requestId, row)
				Object.assign(users, body.users)
				Object.assign(names, body.channels)
				setExporting(found.size || 1)
				if (body.usage.length < 200) break
			}
			const all = [...found.values()]
			downloadCsv(
				`gateway-usage-${bucket}.csv`,
				["Time", "Request ID", "User", "Model", "Channel", "Endpoint", "Input tokens", "Output tokens", "Quota", "USD", "Milliseconds", "HTTP status", "Outcome", "Error"],
				all.map((row) => [row.createdAt, row.requestId, users[row.userId] ?? row.userId, row.model, names[row.channelId ?? ""] ?? row.channelId, row.endpoint, row.promptTokens, row.completionTokens, row.quota, quotaToUsd(row.quota ?? 0, per), row.elapsedMs, row.httpStatus, row.status, row.errorCode]),
			)
			notify(`${formatNumber(all.length)} requests exported${all.length >= EXPORT_LIMIT ? " (the most one file holds; narrow the filters for the rest)" : ""}.`)
		} catch (cause) {
			setError(messageOf(cause))
		} finally {
			setExporting(0)
		}
	}
	const clear = () => { setQuery(""); setUser(""); setToken(""); setChannel(""); setStatus("all") }

	return (
		<>
			<PageHeader
				eyebrow="workspace"
				title="Usage & logs"
				description="Every request with its cost and outcome. Prompts and answers are never stored."
				actions={
					<>
						<div className="month-step">
							<button type="button" className="icon-btn" aria-label="Previous month" onClick={() => step(-1)}><ChevronLeft size={18} /></button>
							{/* Firefox and Safari on a computer have no month field, only a box to type 2026-12 into. */}
							<select aria-label="Month (UTC)" value={month} onChange={(event) => setMonth(event.target.value)}>{monthChoices(month).map((value) => <option key={value} value={value}>{monthName(value)}</option>)}</select>
							<button type="button" className="icon-btn" aria-label="Next month" disabled={month >= utcMonth()} onClick={() => step(1)}><ChevronRight size={18} /></button>
						</div>
						<RefreshButton onClick={() => { summary.reload(); log.reload() }} loading={summary.loading || log.loading} />
					</>
				}
			/>
			<ErrorNote message={!bucket ? "Choose a valid month." : error || summary.error || log.error} />
			{!data ? (summary.loading ? <Loading rows={4} /> : null) : (
				<>
					<div className="cards section">
						<StatCard label="Requests" value={<CountUp key={bucket} value={data.requests} format={formatNumber} />} sub={data.requests ? `${formatPercent(data.errors, data.requests)} failed` : "None this month"} />
						<StatCard label="Spend" value={<CountUp key={bucket} value={data.usd * 100} format={(cents) => formatUsd(cents / 100)} />} sub={`${formatNumber(data.quota)} quota units`} />
						<StatCard label="Per request" value={data.requests ? "$" + (data.usd / data.requests).toFixed(4) : "$0"} sub="Average cost" />
						<StatCard label="Tokens" value={<CountUp key={bucket} value={data.promptTokens + data.completionTokens} format={formatNumber} />} sub={`${formatNumber(data.promptTokens)} in · ${formatNumber(data.completionTokens)} out`} />
					</div>
					{data.requests ? (
						<div className="usage-grid section">
							<Panel title="Day by day"><DayChart days={data.daily} per={per} /></Panel>
							<Panel title="By model">
								<RankList empty="No models used." items={data.topModels.slice(0, 5).map((row) => ({ id: row.model, label: <button type="button" className="link-button mono" onClick={() => setQuery(row.model)}>{row.model}</button>, value: row.quota, text: <Money quota={row.quota} per={per} />, sub: `${formatNumber(row.requests)} requests` }))} />
							</Panel>
						</div>
					) : null}
				</>
			)}
			<Panel
				title="Requests"
				actions={<button className="btn btn-small" type="button" disabled={!rows.length} aria-busy={Boolean(exporting) || undefined} onClick={exportAll}><Download size={15} />{exporting ? `Exporting ${formatNumber(exporting)}…` : "Export CSV"}</button>}
			>
				<div className="toolbar">
					<SearchInput value={query} onChange={setQuery} placeholder="Exact model or request ID…" />
					<Segmented label="Filter by outcome" value={status} onChange={setStatus} options={[["all", "All"], ["success", "Worked"], ["error", "Failed"], ["aborted", "Stopped"]]} />
					<span className="filter-control"><select aria-label="Filter by person" value={user} onChange={(event) => setUser(event.target.value)}><option value="">Everyone</option><PersonOptions people={people} value={user} name={log.data?.users[user]} /></select></span>
					<span className="filter-control"><select aria-label="Filter by channel" value={channel} onChange={(event) => setChannel(event.target.value)}><option value="">Every channel</option>{(channels.data?.channels ?? []).map((row) => <option key={row._id} value={row._id}>{row.name}</option>)}</select></span>
					{token ? <button type="button" className="pref-choice" aria-pressed="true" onClick={() => setToken("")}>One key only ✕</button> : null}
				</div>
				{!log.data || (log.loading && !rows.length) ? (log.loading ? <Loading rows={8} /> : null) : rows.length ? (
					<DataTable
						label="Requests, newest first"
						rows={rows}
						busy={log.loading}
						rowKey={(row) => row.requestId}
						onOpen={setDetail}
						openLabel={(row) => "request for " + (row.model ?? "unknown model")}
						columns={[
							{ key: "model", label: "Request", render: (row) => <><code>{row.model ?? "—"}</code><span className="hint">{formatDate(row.createdAt)}</span></> },
							{ key: "user", label: "Person", render: (row) => log.data?.users[row.userId] ?? <span className="hint">deleted user</span> },
							{ key: "channel", label: "Channel", render: (row) => log.data?.channels[row.channelId ?? ""] ?? <span className="hint">none</span> },
							{ key: "tokens", label: "Tokens", num: true, render: (row) => <>{formatNumber((row.promptTokens ?? 0) + (row.completionTokens ?? 0))}<span className="hint">{formatNumber(row.completionTokens)} out</span></> },
							{ key: "cost", label: "Cost", num: true, render: (row) => <Money quota={row.quota ?? 0} per={per} /> },
							{ key: "time", label: "Took", num: true, render: (row) => ((row.elapsedMs ?? 0) / 1000).toFixed(1) + " s" },
							{ key: "result", label: "Result", render: (row) => <Pill tone={row.status === "aborted" ? "idle" : httpTone(row.httpStatus)} quiet={row.status === "success"} dot={row.status === "success"}>{row.status === "success" ? "ok" : row.status === "aborted" ? "stopped" : `${row.httpStatus ?? ""} ${row.errorCode?.replaceAll("_", " ") ?? "failed"}`}</Pill> },
						]}
					/>
				) : (
					<Empty spot={filtered ? "box" : "chart"} cat={filtered ? "grey" : "ginger"}>
						<h3>{filtered ? "Nothing matches" : "No requests this month"}</h3>
						<p>{filtered ? "Model names must match exactly, for example gpt-5-mini." : "New requests show up here within a minute or so, once the scheduler has filed them."}</p>
						{filtered ? <button type="button" className="btn btn-small" onClick={clear}>Clear filters</button> : null}
					</Empty>
				)}
				{page > 0 || more ? (
					<div className="pagination">
						<span className="hint">{formatNumber(page * SIZE + 1)}–{formatNumber(page * SIZE + rows.length)}</span>
						<PageSteps page={page} more={more} loading={log.loading} onPage={setPage} words={["Newer", "Older"]} />
					</div>
				) : null}
			</Panel>
			<Dialog open={Boolean(detail)} title="Request" className="sheet" onClose={() => setDetail(null)}>
				{detail ? (
					<div className="dialog-body">
						<div className="sheet-facts sheet-facts-inline">
							<Pill tone={detail.status === "aborted" ? "idle" : httpTone(detail.httpStatus)}>{detail.httpStatus} {detail.status}</Pill>
							<code>{detail.model}</code>
							<span className="hint">{formatDate(detail.createdAt)}</span>
						</div>
						{detail.errorCode ? <p className="error-help"><strong>{detail.errorCode.replaceAll("_", " ")}</strong>{HINTS[detail.errorCode] ? ` ${HINTS[detail.errorCode]}` : ""}</p> : null}
						<div className="endpoint-box">
							<label>Request ID</label>
							<div><code>{detail.requestId}</code><CopyButton value={detail.requestId} label="Copy request ID" iconOnly /></div>
						</div>
						<dl className="detail-list">
							{([
								["Person", <Link key="user" className="link" href={"/console/users?open=" + detail.userId}>{log.data?.users[detail.userId] ?? "deleted user"}</Link>],
								["Channel", log.data?.channels[detail.channelId ?? ""] ?? "none"],
								["Endpoint", detail.endpoint],
								["Sent to the provider as", detail.mappedModel && detail.mappedModel !== detail.model ? detail.mappedModel : null],
								["Cost", `${formatUsd(quotaToUsd(detail.quota ?? 0, per))} (${formatNumber(detail.quota)} units)`],
								["Input tokens", formatNumber(detail.promptTokens) + (detail.cachedTokens ? `, ${formatNumber(detail.cachedTokens)} cached` : "")],
								["Output tokens", formatNumber(detail.completionTokens)],
								["Took", `${formatNumber(detail.elapsedMs)} ms${detail.firstByteMs ? `, first byte after ${formatNumber(detail.firstByteMs)} ms` : ""}`],
								["Retries", detail.retries ? formatNumber(detail.retries) : null],
								["Streamed", detail.stream ? "Yes" : "No"],
							] as const).filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
						</dl>
					</div>
				) : null}
			</Dialog>
		</>
	)
}
