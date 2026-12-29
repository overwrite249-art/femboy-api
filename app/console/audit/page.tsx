"use client"
import { useEffect, useState } from "react"
import Link from "next/link"
import { ChevronLeft, ChevronRight, Download, ShieldCheck } from "lucide-react"
import { preference } from "../../components/preferences.tsx"
import { downloadCsv } from "../../../lib/console/client-utils.ts"
import { auditSentence } from "../../../lib/console/audit-text.ts"
import { Empty, ErrorNote, Loading, PageHeader, Panel, PersonOptions, RefreshButton, formatDate, useApi, useParam, usePeople, withQuery } from "../ui.tsx"

type Entry = { _id: string; actorId?: string; actorRole?: string; action?: string; targetType?: string; targetId?: string; meta?: Record<string, unknown>; ipHash?: string; createdAt?: string }
const SIZE = 50
const AREAS = [["", "Everything"], ["user", "Users"], ["token", "Keys"], ["channel", "Channels"], ["pricing", "Prices"], ["mapping", "Aliases"], ["groupRatio", "Discounts"], ["redemption", "Credit codes"], ["site", "Site settings"], ["setting", "Stored values"], ["setup", "Scheduler"], ["auth", "Sign-ins"], ["auth.login.failed", "Failed sign-ins"]] as const

/** The day and the time next to it follow the same Dates preference as the rest. */
const zone = () => (preference("dates") === "utc" ? { timeZone: "UTC" } : {})
function dayHeading(value: string): string {
	const date = new Date(value)
	const year = (of: Date) => of.toLocaleDateString("en-US", { year: "numeric", ...zone() })
	// Kept for 400 days, so a day can be last year's.
	return date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", ...(year(date) === year(new Date()) ? {} : { year: "numeric" }), ...zone() })
}

export default function AuditPage() {
	const [area, setArea] = useParam("action")
	const [actor, setActor] = useParam("actor")
	const [page, setPage] = useState(0)
	useEffect(() => setPage(0), [area, actor])
	const list = useApi<{ audit: Entry[]; names: Record<string, string>; quotaPerUnit: number }>(withQuery("/api/admin/audit", { limit: SIZE + 1, skip: page * SIZE, action: area, actorId: actor }))
	const people = usePeople()
	const names = list.data?.names ?? {}
	const loaded = list.data?.audit ?? []
	const rows = loaded.slice(0, SIZE)
	const days = new Map<string, Entry[]>()
	for (const row of rows) {
		const day = row.createdAt ? dayHeading(row.createdAt) : "Undated"
		days.set(day, [...(days.get(day) ?? []), row])
	}
	function exportRows() {
		downloadCsv(`gateway-audit-page-${page + 1}.csv`, ["Time", "Who", "Role", "Action", "Target type", "Target ID", "Details"],
			rows.map((row) => [row.createdAt, names[row.actorId ?? ""] ?? row.actorId, row.actorRole, row.action, row.targetType, row.targetId, JSON.stringify(row.meta ?? {})]))
	}
	return (
		<>
			<PageHeader
				eyebrow="system"
				title="Audit trail"
				description="Who changed what, and when. Kept for 400 days; secrets are never written here."
				actions={
					<>
						<RefreshButton onClick={list.reload} loading={list.loading} />
						<button className="btn btn-small" type="button" onClick={exportRows} disabled={!rows.length}><Download size={16} />Export page</button>
					</>
				}
			/>
			<ErrorNote message={list.error} />
			<Panel>
				<div className="toolbar">
					<span className="filter-control"><select aria-label="Filter by area" value={area} onChange={(event) => setArea(event.target.value)}>{AREAS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></span>
					<span className="filter-control"><select aria-label="Filter by person" value={actor} onChange={(event) => setActor(event.target.value)}><option value="">Anyone</option><PersonOptions people={people} value={actor} name={names[actor]} /></select></span>
				</div>
				{!list.data ? (list.loading ? <Loading rows={6} /> : null) : rows.length ? (
					<div className="audit-days" aria-busy={list.loading || undefined}>
						{[...days].map(([day, entries]) => (
							<section key={day}>
								<h3>{day}</h3>
								<ul>
									{entries.map((row) => {
										const who = names[row.actorId ?? ""] ?? (row.actorId === "unknown" ? "Someone" : "A deleted user")
										const { text, target, href, notes } = auditSentence(row, names, list.data?.quotaPerUnit)
										return (
											<li key={row._id} data-bad={row.action === "auth.login.failed" || undefined}>
												<details>
													<summary>
														<time>{row.createdAt ? new Date(row.createdAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", ...zone() }) : "—"}</time>
														<span><strong>{who}</strong> {text}{target ? <> {href ? <Link className="link" href={href}>{target}</Link> : <code>{target}</code>}</> : null}{notes ? <small>{notes}</small> : null}</span>
													</summary>
													<dl className="detail-list">
														{([["Action", row.action], ["Target", `${row.targetType ?? ""} ${row.targetId ?? ""}`], ["Role at the time", row.actorRole], ["Exact time", formatDate(row.createdAt)], ["Address fingerprint", row.ipHash?.slice(0, 12)], ["Details", row.meta && Object.keys(row.meta).length ? JSON.stringify(row.meta) : null]] as const).filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
													</dl>
												</details>
											</li>
										)
									})}
								</ul>
							</section>
						))}
					</div>
				) : (
					<Empty spot={area || actor ? "box" : "scroll"} cat="tuxedo">
						<h3>{area || actor ? "Nothing matches" : "Nothing has changed yet"}</h3>
						<p>{area || actor ? "Try another area or person." : "Changes to people, keys, channels and prices show up here."}</p>
						{area || actor ? <button className="btn btn-small" type="button" onClick={() => { setArea(""); setActor("") }}>Clear filters</button> : null}
					</Empty>
				)}
				{page > 0 || loaded.length > SIZE ? (
					<div className="pagination">
						<span className="hint">Page {page + 1}</span>
						<div>
							<button type="button" className="btn btn-small" disabled={page === 0 || list.loading} onClick={() => setPage(page - 1)}><ChevronLeft size={16} />Newer</button>
							<button type="button" className="btn btn-small" disabled={loaded.length <= SIZE || list.loading} onClick={() => setPage(page + 1)}>Older<ChevronRight size={16} /></button>
						</div>
					</div>
				) : null}
			</Panel>
			<p className="privacy-note"><ShieldCheck size={16} />Addresses are stored as one-way fingerprints: the same person looks the same, but the address cannot be read back.</p>
		</>
	)
}
