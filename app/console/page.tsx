"use client"
import Link from "next/link"
import { ArrowUpRight, ChevronRight, CircleAlert, CircleCheck, Info, KeyRound, Play, Plus, TriangleAlert, UserPlus } from "lucide-react"
import { CopyButton } from "../components/interface.tsx"
import { CatRoute } from "../components/cats.tsx"
import { useSession } from "./session-context.tsx"
import { AccountHome } from "./account/home.tsx"
import { Quickstart, useOrigin } from "./quickstart.tsx"
import {
	CountUp,
	DayChart,
	Empty,
	ErrorNote,
	Loading,
	Money,
	Panel,
	Pill,
	RankList,
	RefreshButton,
	StatCard,
	WelcomeBanner,
	formatDate,
	formatNumber,
	formatPercent,
	formatUsd,
	httpTone,
	quotaToUsd,
	useApi,
	useGreeting,
} from "./ui.tsx"
import type { Day } from "./ui.tsx"

type Attention = { id: string; tone: "bad" | "warn" | "info"; title: string; detail: string; href: string }
type Overview = {
	summary: {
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
	siteName: string
	quotaPerUnit: number
	month: string
	inventory: { channels: number; enabledChannels: number; tokens: number; users: number }
	coordination: string
	attention: Attention[]
	failures: { requestId: string; model: string; user: string; httpStatus: number; errorCode?: string; createdAt: string }[]
}

const TONE_ICON = { bad: CircleAlert, warn: TriangleAlert, info: Info }

function AttentionList({ items }: { items: Attention[] }) {
	if (!items.length)
		return (
			<div className="all-well">
				<CircleCheck size={20} />
				<strong>Nothing needs you.</strong> Channels are up and balances are in order.
			</div>
		)
	return (
		<ul className="attention">
			{items.map((item) => {
				const Icon = TONE_ICON[item.tone]
				return (
					<li key={item.id} data-tone={item.tone}>
						<Link href={item.href}>
							<Icon size={20} aria-hidden="true" />
							<span>
								<strong>{item.title}</strong>
								<small>{item.detail}</small>
							</span>
							<ChevronRight size={18} aria-hidden="true" />
						</Link>
					</li>
				)
			})}
		</ul>
	)
}

function OperatorHome() {
	const user = useSession()
	const overview = useApi<Overview>("/api/admin/overview")
	const origin = useOrigin()
	const greeting = useGreeting()
	const data = overview.data
	const summary = data?.summary
	const today = summary?.daily.at(-1)
	const steps = data
		? [
				{ label: "Connect a provider", done: data.inventory.channels > 0, href: "/console/channels#create" },
				{ label: "Issue a key", done: data.inventory.tokens > 0, href: "/console/tokens#create" },
				{ label: "Send a first request", done: data.summary.requests > 0, href: "/console/playground" },
			]
		: []
	return (
		<>
			<WelcomeBanner
				eyebrow={greeting.toLowerCase()}
				title={user?.displayName || user?.username || "Overview"}
				description={
					today
						? `${formatNumber(today.requests)} requests and ${formatUsd(quotaToUsd(today.quota, data?.quotaPerUnit ?? 0))} so far today (UTC).`
						: "Here is how the gateway is doing."
				}
				actions={
					<>
						<Link className="btn btn-primary" href="/console/tokens#create">
							<KeyRound size={16} />
							New key
						</Link>
						<Link className="btn" href="/console/users#create">
							<UserPlus size={16} />
							Add user
						</Link>
						<Link className="btn" href="/console/channels#create">
							<Plus size={16} />
							Add channel
						</Link>
					</>
				}
			/>
			<ErrorNote message={overview.error} />
			{!data || !summary ? (
				overview.loading ? <Loading rows={6} /> : null
			) : (
				<>
					{steps.some((step) => !step.done) ? (
						<ol className="first-steps section">
							{steps.map((step, index) => (
								<li key={step.label} data-done={step.done || undefined}>
									<Link href={step.href}>
										<span>{step.done ? <CircleCheck size={20} /> : index + 1}</span>
										{step.label}
									</Link>
								</li>
							))}
						</ol>
					) : null}
					<section className="section" aria-label="Needs attention">
						<AttentionList items={data.attention} />
					</section>
					<section className="section" aria-label="This month">
						<div className="section-head">
							<h2 className="section-title">This month</h2>
							<span className="section-note">{new Date(data.month.slice(0, 4) + "-" + data.month.slice(4) + "-01T00:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}, UTC</span>
							<RefreshButton onClick={overview.reload} loading={overview.loading} />
						</div>
						<div className="cards cards-with-cat">
							<StatCard label="Requests" value={<CountUp value={summary.requests} format={formatNumber} />} sub={`${formatNumber(today?.requests ?? 0)} today`} />
							<StatCard label="Spend" value={<CountUp value={summary.usd * 100} format={(cents) => formatUsd(cents / 100)} />} sub={`${formatNumber(summary.quota)} quota units`} />
							<StatCard label="Tokens" value={<CountUp value={summary.promptTokens + summary.completionTokens} format={formatNumber} />} sub={`${formatNumber(summary.promptTokens)} in · ${formatNumber(summary.completionTokens)} out`} />
							<StatCard label="Failed" value={formatPercent(summary.errors, summary.requests)} sub={summary.requests ? `${formatNumber(summary.errors)} requests` : "No traffic yet"} />
							<CatRoute along=".card" className="cat-on-cards" color="ginger" start={1} height={34} />
						</div>
					</section>
					<section className="section">
						<Panel title="Day by day">
							{summary.requests ? (
								<DayChart days={summary.daily} per={data.quotaPerUnit} />
							) : (
								<Empty spot="chart" cat="ginger">
									<h3>No traffic this month</h3>
									<p>The chart fills in as soon as a request goes through.</p>
									<Link className="btn btn-small" href="/console/playground">
										<Play size={15} />
										Open playground
									</Link>
								</Empty>
							)}
						</Panel>
					</section>
					<div className="split section">
						<Panel title="Models" actions={<Link className="subtle-link" href="/console/usage">All usage <ArrowUpRight size={15} /></Link>}>
							<RankList
								empty="No model has been used this month."
								items={summary.topModels.slice(0, 6).map((row) => ({
									id: row.model,
									label: <code>{row.model}</code>,
									value: row.quota,
									text: <Money quota={row.quota} per={data.quotaPerUnit} />,
									sub: `${formatNumber(row.requests)} requests`,
								}))}
							/>
						</Panel>
						<Panel title="People" actions={<Link className="subtle-link" href="/console/users?sort=used">All users <ArrowUpRight size={15} /></Link>}>
							<RankList
								empty="Nobody has spent anything this month."
								items={summary.topUsers.slice(0, 6).map((row) => ({
									id: row.id,
									label: <Link className="link" href={"/console/users?open=" + row.id}>{row.name ?? "deleted user"}</Link>,
									value: row.quota,
									text: <Money quota={row.quota} per={data.quotaPerUnit} />,
									sub: `${formatNumber(row.requests)} requests`,
								}))}
							/>
						</Panel>
					</div>
					<div className="split section">
						<Panel title="Latest failures" actions={<Link className="subtle-link" href="/console/usage?status=error">All failures <ArrowUpRight size={15} /></Link>}>
							{data.failures.length ? (
								<ul className="fail-list">
									{data.failures.map((row) => (
										<li key={row.requestId}>
											<Pill tone={httpTone(row.httpStatus)}>{row.httpStatus || "—"}</Pill>
											<span>
												<code>{row.model}</code>
												<small>{row.user} · {row.errorCode?.replaceAll("_", " ") ?? "failed"}</small>
											</span>
											<time>{formatDate(row.createdAt)}</time>
										</li>
									))}
								</ul>
							) : (
								<p className="hint">No failed requests this month.</p>
							)}
						</Panel>
						<Panel title="Connect an app">
							<div className="endpoint-box">
								<label>OpenAI-compatible base URL</label>
								<div>
									<code>{origin}/v1</code>
									<CopyButton value={origin + "/v1"} label="Copy base URL" iconOnly />
								</div>
							</div>
							<dl className="detail-list">
								{[
									["Channels on", `${data.inventory.enabledChannels} of ${data.inventory.channels}`],
									["Keys issued", formatNumber(data.inventory.tokens)],
									["People", formatNumber(data.inventory.users)],
									["One dollar is", formatNumber(data.quotaPerUnit) + " units"],
								].map(([label, value]) => (
									<div key={label}><dt>{label}</dt><dd>{value}</dd></div>
								))}
							</dl>
							<Link className="subtle-link" href="/console/docs">Code examples <ArrowUpRight size={15} /></Link>
						</Panel>
					</div>
				</>
			)}
		</>
	)
}

export default function OverviewPage() {
	const user = useSession()
	const greeting = useGreeting()
	if (user?.role === "root" || user?.role === "admin") return <OperatorHome />
	return (
		<>
			<WelcomeBanner
				eyebrow={greeting.toLowerCase()}
				title={user?.displayName || user?.username || "Welcome"}
				description="Your balance, your keys and what they have been used for."
				actions={
					<Link href="/console/playground" className="btn btn-primary">
						<Play size={16} />
						Open playground
					</Link>
				}
			/>
			<AccountHome />
			<section className="section">
				<div className="section-head"><h2 className="section-title">First request</h2></div>
				<Quickstart />
			</section>
		</>
	)
}
