"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import "./console.css"
import {
	Activity,
	ArrowRight,
	BookOpen,
	Boxes,
	ChevronRight,
	CircleUserRound,
	Gift,
	KeyRound,
	LayoutDashboard,
	LogOut,
	Menu,
	Moon,
	PanelLeftClose,
	PanelLeftOpen,
	Palette,
	Play,
	Search,
	Settings2,
	ShieldCheck,
	SlidersHorizontal,
	Sun,
	UsersRound,
	Wallet,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import {
	Brand,
	Dialog,
	HangerMark,
	ThemePicker,
	useSiteName,
	useTheme,
} from "../components/interface.tsx"
import { api, loadSession, messageOf, signOut } from "./api.ts"
import type { ConsoleUser } from "./api.ts"
import { SessionContext, SessionRefreshContext } from "./session-context.tsx"
import { formatUsd } from "./ui.tsx"
import { Cat } from "../components/cats.tsx"
import { SoftImage } from "../components/depth.tsx"
import { TiltField } from "../components/tilt.tsx"
import { matchesSearch } from "../../lib/console/client-utils.ts"

type NavEntry = {
	href: string
	label: string
	group: string
	icon: LucideIcon
	description: string
	/** For people whose role gets them less of the page. */
	brief?: string
	member?: boolean
	root?: boolean
}
const NAV: NavEntry[] = [
	{ href: "/console", label: "Overview", group: "Workspace", icon: LayoutDashboard, description: "How the gateway is doing right now", member: true },
	{ href: "/console/account", label: "My account", group: "Workspace", icon: CircleUserRound, description: "Balance, your keys and your usage", member: true },
	{ href: "/console/playground", label: "Playground", group: "Workspace", icon: Play, description: "Try a chat completion request", member: true },
	{ href: "/console/usage", label: "Usage & logs", group: "Workspace", icon: Activity, description: "Every request, what it cost and why it failed" },
	{ href: "/console/channels", label: "Channels", group: "Manage", icon: Boxes, description: "Provider accounts, priority and health" },
	{ href: "/console/tokens", label: "API keys", group: "Manage", icon: KeyRound, description: "Issue, limit and rotate gateway keys" },
	{ href: "/console/users", label: "Users", group: "Manage", icon: UsersRound, description: "People, roles, balances and limits" },
	{ href: "/console/pricing", label: "Pricing", group: "Manage", icon: Wallet, description: "Model prices, aliases and group discounts" },
	{ href: "/console/redemption", label: "Credit codes", group: "Manage", icon: Gift, description: "Codes people redeem for balance" },
	{ href: "/console/audit", label: "Audit trail", group: "System", icon: ShieldCheck, description: "Who changed what, and when" },
	{ href: "/console/site", label: "Site settings", group: "System", icon: Palette, description: "Branding, sign-up, maintenance and defaults", brief: "Branding, the announcement and defaults" },
	{ href: "/console/setup", label: "Scheduler", group: "System", icon: SlidersHorizontal, description: "Maintenance jobs that keep usage up to date", root: true },
	{ href: "/console/settings", label: "Preferences", group: "System", icon: Settings2, description: "Appearance, sign-in methods and stored values", brief: "Appearance and sign-in methods", member: true },
	{ href: "/console/docs", label: "API reference", group: "System", icon: BookOpen, description: "Endpoints, examples and troubleshooting", member: true },
]
function active(path: string, href: string) {
	return href === "/console"
		? path === href
		: path === href || path.startsWith(href + "/")
}

type Hit = { key: string; label: string; detail: string; icon: LucideIcon; run: () => void }
const HIT_ICONS: Record<string, LucideIcon> = { user: UsersRound, channel: Boxes, key: KeyRound }

export default function ConsoleLayout({ children }: { children: ReactNode }) {
	const pathname = usePathname() ?? "/console"
	const router = useRouter()
	const [user, setUser] = useState<ConsoleUser | null>(null)
	const [checked, setChecked] = useState(false)
	const [logoutError, setLogoutError] = useState("")
	const [leaving, setLeaving] = useState(false)
	const [compact, setCompact] = useState(false)
	const [mobile, setMobile] = useState(false)
	const [palette, setPalette] = useState(false)
	const [query, setQuery] = useState("")
	const [selected, setSelected] = useState(0)
	const [host, setHost] = useState("")
	const [apple, setApple] = useState(false)
	const [found, setFound] = useState<{ query: string; hits: Array<{ kind: string; label: string; detail: string; href: string }> }>({ query: "", hits: [] })
	const [offline, setOffline] = useState("")
	const [recheck, setRecheck] = useState(0)
	const searchRef = useRef<HTMLInputElement>(null)
	const siteName = useSiteName()
	const { setTheme, dark } = useTheme()
	const refreshSession = useCallback(() => setRecheck((value) => value + 1), [])
	useEffect(() => {
		setHost(window.location.host)
		setApple(/Mac|iPhone|iPad/.test(navigator.platform))
		window.addEventListener("console:recheck-session", refreshSession)
		return () => window.removeEventListener("console:recheck-session", refreshSession)
	}, [refreshSession])
	useEffect(() => {
		setMobile(false)
		setPalette(false)
	}, [pathname])
	useEffect(() => {
		let cancelled = false
		let retry: ReturnType<typeof setTimeout> | undefined
		loadSession()
			.then((value) => {
				if (cancelled) return
				setUser(value)
				setChecked(true)
				setOffline("")
				if (!value)
					router.replace("/login?redirect=" + encodeURIComponent(pathname + window.location.search))
			})
			.catch((cause: unknown) => {
				// Not an answer about the session, so nobody is signed out for it.
				if (cancelled) return
				setOffline(messageOf(cause))
				retry = setTimeout(refreshSession, 5000)
			})
		return () => {
			cancelled = true
			if (retry) clearTimeout(retry)
		}
	}, [router, pathname, recheck, refreshSession])
	useEffect(() => {
		const keyboard = (event: KeyboardEvent) => {
			// By position as well: on a Ukrainian layout the same key types "л".
			if ((event.metaKey || event.ctrlKey) && (event.code === "KeyK" || event.key.toLowerCase() === "k")) {
				event.preventDefault()
				// Not on top of a form or a question: going somewhere else from
				// there would throw away what is in it.
				if ([...document.querySelectorAll("dialog[open]")].some((dialog) => !dialog.matches(".command-dialog, .mobile-navigation"))) return
				setQuery("")
				setSelected(0)
				setPalette((value) => !value)
			}
		}
		window.addEventListener("keydown", keyboard)
		return () => window.removeEventListener("keydown", keyboard)
	}, [])
	useEffect(() => {
		if (palette) searchRef.current?.focus()
	}, [palette])
	// Before the first paint of the console, so the page does not slide over.
	useLayoutEffect(() => {
		let saved: string | null = null
		try {
			saved = localStorage.getItem("femboy-ui-sidebar")
		} catch {
			/* optional */
		}
		// On a tablet the full menu takes a third of the screen, so it starts folded.
		setCompact(saved ? saved === "compact" : window.matchMedia("(max-width: 1000px)").matches)
	}, [])
	const admin = user?.role === "root" || user?.role === "admin"
	const nav = NAV.filter(
		(entry) =>
			(admin || entry.member) && (!entry.root || user?.role === "root"),
	).map((entry) => (entry.brief && (entry.member ? !admin : user?.role !== "root") ? { ...entry, description: entry.brief } : entry))
	const current = NAV.find((entry) => active(pathname, entry.href))
	const allowed = !current || nav.some((entry) => entry.href === current.href)
	const pageName = current?.label
	useEffect(() => {
		// Every console page had the same name in the tab bar and the history.
		if (!pageName) return
		const before = document.title, ours = `${pageName} · ${siteName}`
		document.title = ours
		return () => {
			// The next page may have put its own name there already.
			if (document.title === ours) document.title = before
		}
	}, [pageName, siteName])
	const go = (href: string) => {
		setPalette(false)
		router.push(href)
	}
	const term = query.trim()
	const lookup = admin && term.length > 1
	// Hits for what was typed before must not be offered for what is typed now.
	const searching = lookup && found.query !== term
	const results: Hit[] = [
		...nav
			.filter((entry) => matchesSearch(query, entry.label, entry.description, entry.group))
			.map((entry) => ({ key: entry.href, label: entry.label, detail: entry.description, icon: entry.icon, run: () => go(entry.href) })),
		...(lookup && !searching ? found.hits : []).map((hit) => ({
			key: hit.kind + hit.href + hit.label,
			label: hit.label,
			detail: hit.detail,
			icon: HIT_ICONS[hit.kind] ?? Search,
			run: () => go(hit.href),
		})),
		...[
			{ key: "theme", label: dark ? "Switch to light" : "Switch to dark", detail: "Theme", icon: dark ? Sun : Moon, run: () => { setPalette(false); setTheme(dark ? "light" : "dark") } },
			{ key: "leave", label: "Sign out", detail: "End this session", icon: LogOut, run: () => { setPalette(false); void leave() } },
		].filter((entry) => matchesSearch(query, entry.label, entry.detail)),
	]
	useEffect(() => {
		if (!palette || !lookup) {
			setFound({ query: "", hits: [] })
			return
		}
		const controller = new AbortController()
		const timer = setTimeout(() => {
			api.get<{ results: typeof found.hits }>("/api/admin/search?q=" + encodeURIComponent(term), controller.signal)
				.then((body) => setFound({ query: term, hits: body.results }))
				.catch(() => {
					if (!controller.signal.aborted) setFound({ query: term, hits: [] })
				})
		}, 220)
		return () => {
			clearTimeout(timer)
			controller.abort()
		}
	}, [palette, lookup, term])
	useEffect(() => {
		if (palette)
			document
				.getElementById("command-item-" + selected)
				?.scrollIntoView({ block: "nearest" })
	}, [palette, selected])
	function toggleCompact() {
		setCompact(!compact)
		try {
			localStorage.setItem(
				"femboy-ui-sidebar",
				compact ? "expanded" : "compact",
			)
		} catch {
			/* optional */
		}
	}
	async function leave() {
		if (leaving) return
		setLeaving(true)
		setLogoutError("")
		try {
			await signOut()
			setUser(null)
			router.replace("/login")
		} catch {
			setLogoutError(
				"Sign-out failed. Your session may still be active; please retry.",
			)
		} finally {
			setLeaving(false)
		}
	}
	function navigation() {
		return (
			<>
				<Link
					href="/console"
					className="sidebar-brand"
					aria-label={siteName + " console home"}
				>
					<Brand compact={compact && !mobile} />
				</Link>
				<div className="deployment nav-copy">
					<span className="deployment-label">Deployment</span>
					<span className="deployment-host" title={host || undefined}>{host || "\u2026"}</span>
				</div>
				<nav className="nav" aria-label="Main navigation">
					{["Workspace", "Manage", "System"].map((group) =>
						nav.some((entry) => entry.group === group) ? (
							<div className="nav-group" key={group}>
								<div className="nav-label">{group}</div>
								{nav
									.filter((entry) => entry.group === group)
									.map(({ href, label, icon: Icon }) => (
										<Link
											key={href}
											href={href}
											className={
												active(pathname, href) ? "nav-item active" : "nav-item"
											}
											title={compact ? label : undefined}
											// The page already open changes nothing, so nothing else closes the drawer.
											onClick={() => setMobile(false)}
											aria-current={active(pathname, href) ? "page" : undefined}
										>
											<Icon size={19} />
											<span className="nav-copy">{label}</span>
										</Link>
									))}
							</div>
						) : null,
					)}
				</nav>
				<div className="sidebar-foot">
					<Cat className="cat-on-sidebar" pose="loaf" color="grey" />
					<div className="who">
						<Link href="/console/account" className="who-link" title="My account" onClick={() => setMobile(false)}>
							<span className="avatar">
								{[...(user?.displayName || user?.username || "?")][0].toUpperCase()}
							</span>
							<span className="nav-copy">
								<span className="who-name">
									{user?.displayName || user?.username || "Signing in…"}
								</span>
								<span className="who-role">
									{user ? `${user.role} · ${formatUsd((user.quota ?? 0) / (user.quotaPerUnit || 500_000))}` : "Checking session"}
								</span>
							</span>
						</Link>
						<button
							className="icon-btn"
							type="button"
							onClick={leave}
							disabled={leaving}
							aria-label="Sign out"
							title="Sign out"
						>
							<LogOut size={18} />
						</button>
					</div>
				</div>
			</>
		)
	}
	return (
		<SessionContext.Provider value={user}>
		<SessionRefreshContext.Provider value={refreshSession}>
			<TiltField />
			<div className={"shell" + (compact ? " shell-compact" : "")}>
				<a className="skip-link" href="#main-content">
					Skip to content
				</a>
				<aside className="sidebar">{navigation()}</aside>
				<Dialog
					open={mobile}
					title="Navigation"
					onClose={() => setMobile(false)}
					className="mobile-navigation"
				>
					<div className="mobile-sidebar">
						{navigation()}
						<ThemePicker />
					</div>
				</Dialog>
				<div className="main">
					<header className="topbar">
						<div className="topbar-left">
							<button
								type="button"
								className="icon-btn desktop-only"
								onClick={toggleCompact}
								aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
							>
								{compact ? (
									<PanelLeftOpen size={19} />
								) : (
									<PanelLeftClose size={19} />
								)}
							</button>
							<button
								type="button"
								className="icon-btn mobile-only"
								onClick={() => setMobile(true)}
								aria-label="Open navigation"
							>
								<Menu size={21} />
							</button>
							<div className="breadcrumbs">
								<span>{current?.group ?? "Workspace"}</span>
								<ChevronRight size={14} />
								<strong>{current?.label ?? "Console"}</strong>
							</div>
						</div>
						<div className="topbar-actions">
							<button
								type="button"
								className="command-trigger"
								onClick={() => {
									setQuery("")
									setSelected(0)
									setPalette(true)
								}}
								aria-label="Search console"
							>
								<Search size={17} />
								<span>Quick search…</span>
								<kbd>{apple ? "⌘ K" : "Ctrl K"}</kbd>
							</button>
							<ThemePicker />
						</div>
					</header>
					<main id="main-content" className="content" tabIndex={-1}>
						{logoutError ? (
							<p role="alert" className="auth-error">
								{logoutError}
							</p>
						) : null}
						{offline ? (
							<div className="offline-note" role="status">
								{offline} Trying again…
							</div>
						) : null}
						{!checked ? (
							<div className="session-loading" role="status">
								<span className="loader" />
								Checking session…
							</div>
						) : !user ? (
							<div className="empty">Redirecting to sign-in…</div>
						) : !allowed ? (
							<div className="restricted-state">
								<SoftImage className="state-art" src="/images/wardrobe.webp" width={620} height={524} puff={0.4} gloss={0.15} eager />
								<h1>{current?.root ? "This page is for root" : "This page is for admins"}</h1>
								<p>
									You are signed in as {user.displayName || user.username}. Ask{" "}
									{current?.root ? "someone with a root account" : "an administrator"} if you need to get in here.
								</p>
								<Link className="btn btn-primary" href="/console">
									Back to overview
								</Link>
							</div>
						) : (
							<div className="page" key={pathname}>{children}</div>
						)}
						<footer className="console-footer">
							<span>
								<HangerMark size={15} />
								{siteName}
							</span>
							<Link href="/console/docs">
								Developer reference <ArrowRight size={13} />
							</Link>
						</footer>
					</main>
				</div>
				<Dialog
					open={palette}
					title="Jump to anything"
					onClose={() => setPalette(false)}
					className="command-dialog"
				>
					<div className="command-search">
						<Search size={21} />
						<input
							ref={searchRef}
							role="combobox"
							aria-expanded="true"
							aria-controls="command-results"
							aria-activedescendant={results[selected] ? "command-item-" + selected : undefined}
							autoComplete="off"
							spellCheck={false}
							aria-label="Search pages and actions"
							placeholder={admin ? "Pages, people, keys, channels…" : "Pages and actions…"}
							value={query}
							onChange={(event) => {
								setQuery(event.target.value)
								setSelected(0)
							}}
							onKeyDown={(event) => {
								// While a word is being composed the keys belong to it.
								if (event.nativeEvent.isComposing) return
								if (event.key === "ArrowDown") {
									event.preventDefault()
									// Never below the first: with nothing found yet, that left
									// Enter without a result when some came in.
									setSelected((value) =>
										Math.max(0, Math.min(value + 1, results.length - 1)),
									)
								}
								if (event.key === "ArrowUp") {
									event.preventDefault()
									setSelected((value) => Math.max(0, value - 1))
								}
								if (event.key === "Enter" && results[selected]) {
									event.preventDefault()
									results[selected].run()
								}
							}}
						/>
					</div>
					<div className="command-results" id="command-results" role="listbox" aria-label="Results">
						{results.length ? (
							results.map((entry, index) => (
								<button
									id={"command-item-" + index}
									key={entry.key}
									type="button"
									role="option"
									aria-selected={selected === index}
									tabIndex={-1}
									className={
										selected === index
											? "command-result selected"
											: "command-result"
									}
									onPointerMove={() => setSelected(index)}
									onClick={entry.run}
								>
									<entry.icon size={20} />
									<span>
										<strong>{entry.label}</strong>
										<small>{entry.detail}</small>
									</span>
									<ArrowRight size={16} />
								</button>
							))
						) : (
							<div className="empty">
								{searching ? "Searching…" : <>Nothing matches “{query}”.</>}
							</div>
						)}
					</div>
					<div className="command-foot">
						<span>↑ ↓ to browse · Enter to open</span>
						<span>Esc to close</span>
					</div>
				</Dialog>
			</div>
		</SessionRefreshContext.Provider>
		</SessionContext.Provider>
	)
}
