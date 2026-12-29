"use client"
import { useCallback, useEffect, useState } from "react"
import type { FormEvent } from "react"
import Link from "next/link"
import { KeyRound, Minus, Plus, Trash2, UserPlus, Wallet } from "lucide-react"
import { Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { keyState } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import { useSession, useSessionRefresh } from "../session-context.tsx"
import {
	AmountField,
	Callout,
	DataTable,
	Empty,
	ErrorNote,
	Loading,
	Money,
	PageHeader,
	Pager,
	Panel,
	Pill,
	RefreshButton,
	SearchInput,
	Segmented,
	Switch,
	formatDate,
	formatDay,
	formatNumber,
	formatUsd,
	httpTone,
	quotaToUsd,
	statusTone,
	useApi,
	useParam,
	useSettled,
	withQuery,
} from "../ui.tsx"

type User = {
	_id: string
	username: string
	displayName?: string
	email?: string
	role: string
	status: string
	group: string
	quota: number
	usedQuota: number
	requestCount: number
	rpmLimit?: number
	tpmLimit?: number
	createdAt?: string
	lastLoginAt?: string
	keys: number
}
const SIZE = 50
const SORTS = [["newest", "Newest first"], ["used", "Biggest spenders"], ["lowest", "Lowest balance"], ["balance", "Highest balance"], ["seen", "Last signed in"], ["name", "Name"]] as const
const BLANK = { username: "", displayName: "", email: "", role: "user", group: "default", quota: null as number | null, password: "" }

export default function UsersPage() {
	const session = useSession()
	const refreshSession = useSessionRefresh()
	const root = session?.role === "root"
	const confirm = useConfirm()
	const notify = useToast()
	const [query, setQuery] = useParam("q")
	const [sort, setSort] = useParam("sort", "newest")
	const [open, setOpen] = useParam("open")
	const [role, setRole] = useState("all")
	const [status, setStatus] = useState("all")
	const [page, setPage] = useState(0)
	const search = useSettled(query)
	useEffect(() => setPage(0), [search, role, status, sort])
	const list = useApi<{ users: User[]; total: number; quotaPerUnit: number }>(
		withQuery("/api/admin/users", { limit: SIZE, skip: page * SIZE, q: search, role, status, sort }),
		{ keep: true },
	)
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
	useEffect(() => setPicked(new Set()), [search, role, status, sort, page])
	const [bulk, setBulk] = useState<"credit" | "group" | null>(null)
	const [bulkAmount, setBulkAmount] = useState<number | null>(null)
	const [bulkGroup, setBulkGroup] = useState("")
	const [creating, setCreating] = useState<typeof BLANK | null>(null)
	const [formError, setFormError] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const per = list.data?.quotaPerUnit ?? 500_000
	const rows = list.data?.users ?? []
	const manageable = (user: User) => root || user.role === "user"
	const filtered = Boolean(search || role !== "all" || status !== "all")

	useEffect(() => {
		const hash = () => {
			if (window.location.hash !== "#create") return
			setCreating(BLANK)
			setFormError("")
			history.replaceState(null, "", window.location.pathname + window.location.search)
		}
		hash()
		window.addEventListener("hashchange", hash)
		return () => window.removeEventListener("hashchange", hash)
	}, [])

	async function run(action: () => Promise<unknown>, onError = setError) {
		if (busy) return
		setBusy(true)
		onError("")
		try {
			await action()
			list.reload()
		} catch (cause) {
			onError(messageOf(cause))
		} finally {
			setBusy(false)
		}
	}
	function create(event: FormEvent) {
		event.preventDefault()
		if (!creating) return
		void run(async () => {
			const { password, quota, ...rest } = creating
			const { user } = await api.post<{ user: User }>("/api/admin/users", { ...rest, quota: quota ?? 0 })
			// The account exists from here on, so the form must not stay open:
			// sending it again could only answer "that username is taken".
			setCreating(null)
			setOpen(user._id)
			if (password) {
				try {
					await api.post(`/api/admin/users/${user._id}/password`, { password })
				} catch (cause) {
					notify(`${user.username} was added, but without a password (${messageOf(cause).replace(/\.$/, "")}). Set one under Access.`, "bad")
					return
				}
			}
			notify(`${user.username} added.`)
		}, setFormError)
	}
	function applyBulk(action: string, extra: Record<string, unknown> = {}) {
		void run(async () => {
			const result = await api.post<{ done: number; failed: { message: string }[] }>("/api/admin/users/bulk", { ids: [...picked], action, ...extra })
			setBulk(null)
			setPicked(new Set())
			notify(`${formatNumber(result.done)} ${result.done === 1 ? "account" : "accounts"} updated.`)
			if (result.failed.length) setError(`${result.failed.length} not changed: ${[...new Set(result.failed.map((item) => item.message))].join("; ")}.`)
		}, bulk ? setFormError : setError)
	}
	async function bulkDisable() {
		if (await confirm({ title: `Turn off ${picked.size} ${picked.size === 1 ? "account" : "accounts"}?`, description: "Their console access and every key they own stop working until you turn them back on.", action: "Turn off", danger: true })) applyBulk("disable")
	}

	return (
		<>
			<PageHeader
				eyebrow="manage"
				title="Users"
				description="Everyone with an account here. Open a person to top them up, set limits or see what they have been doing."
				actions={
					<>
						<RefreshButton onClick={list.reload} loading={list.loading} />
						<button className="btn btn-primary" type="button" onClick={() => { setCreating(BLANK); setFormError("") }}>
							<UserPlus size={16} />
							Add user
						</button>
					</>
				}
			/>
			<ErrorNote message={error || list.error} />
			<Panel>
				<div className="toolbar">
					<SearchInput value={query} onChange={setQuery} placeholder="Name, username or email…" />
					<span className="filter-control"><select aria-label="Filter by role" value={role} onChange={(event) => setRole(event.target.value)}><option value="all">Every role</option><option value="user">Users</option><option value="admin">Admins</option><option value="root">Root</option></select></span>
					<span className="filter-control"><select aria-label="Filter by state" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">On and off</option><option value="enabled">On</option><option value="disabled">Off</option><option value="deleted">Deleted</option></select></span>
					<span className="filter-control"><select aria-label="Sort by" value={sort} onChange={(event) => setSort(event.target.value)}>{SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></span>
				</div>
				{picked.size ? (
					<div className="bulk-bar" role="region" aria-label="Actions for the selected accounts">
						<strong>{picked.size} selected</strong>
						<button type="button" className="btn btn-small" disabled={busy} onClick={() => { setBulk("credit"); setBulkAmount(null); setFormError("") }}><Wallet size={15} />Add balance</button>
						<button type="button" className="btn btn-small" disabled={busy} onClick={() => { setBulk("group"); setBulkGroup(""); setFormError("") }}>Change group</button>
						<button type="button" className="btn btn-small" disabled={busy} onClick={() => applyBulk("enable")}>Turn on</button>
						<button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={bulkDisable}>Turn off</button>
						<button type="button" className="link-button" onClick={() => setPicked(new Set())}>Clear</button>
					</div>
				) : null}
				{!list.data || (list.loading && !rows.length) ? (
					list.loading ? <Loading rows={6} /> : null
				) : rows.length ? (
					<DataTable
						label="Users"
						rows={rows}
						busy={list.loading}
						rowKey={(user) => user._id}
						openLabel={(user) => user.username}
						onOpen={(user) => setOpen(user._id)}
						resting={(user) => user.status !== "enabled"}
						selected={picked}
						onSelect={setPicked}
						selectable={(user) => manageable(user) && user._id !== session?.id && user.status !== "deleted"}
						columns={[
							{ key: "who", label: "Person", render: (user) => (
								<span className="person">
									<span className="avatar" aria-hidden="true">{[...(user.displayName || user.username)][0]?.toUpperCase()}</span>
									<span><strong>{user.displayName || user.username}</strong><span className="hint">@{user.username}{user._id === session?.id ? ", you" : ""}</span></span>
								</span>
							) },
							{ key: "role", label: "Role", render: (user) => <Pill tone={user.role === "user" ? "idle" : "info"} quiet={user.role === "user"}>{user.role}</Pill> },
							{ key: "balance", label: "Balance", num: true, render: (user) => <span data-empty={user.quota <= 0 || undefined} className="balance"><Money quota={user.quota} per={per} /></span> },
							{ key: "used", label: "Spent", num: true, render: (user) => <><Money quota={user.usedQuota} per={per} /><span className="hint">{formatNumber(user.requestCount)} requests</span></> },
							{ key: "keys", label: "Keys", num: true, render: (user) => formatNumber(user.keys) },
							{ key: "group", label: "Group", render: (user) => <code>{user.group}</code> },
							{ key: "state", label: "State", render: (user) => <Pill tone={statusTone(user.status)} dot quiet={user.status === "enabled"}>{user.status === "enabled" ? "on" : user.status === "disabled" ? "off" : "deleted"}</Pill> },
						]}
					/>
				) : (
					<Empty spot="box" cat="grey">
						<h3>Nobody matches</h3>
						<p>{filtered ? "Try another search, role or state." : "Add the first person."}</p>
						{filtered ? <button type="button" className="btn btn-small" onClick={() => { setQuery(""); setRole("all"); setStatus("all") }}>Clear filters</button> : null}
					</Empty>
				)}
				{list.data ? <Pager page={page} size={SIZE} total={list.data.total} loading={list.loading} onPage={setPage} noun={list.data.total === 1 ? "person" : "people"} /> : null}
			</Panel>

			<UserSheet
				key={open || "none"}
				id={open}
				per={per}
				onClose={() => setOpen("")}
				onChanged={() => { list.reload(); if (open === session?.id) refreshSession() }}
			/>

			<Dialog open={Boolean(creating)} title="Add user" className="sheet" onClose={() => setCreating(null)}>
				{creating ? (
					<form onSubmit={create} autoComplete="off">
						<div className="dialog-body">
							<ErrorNote message={formError} />
							<div className="form">
								<div className="field">
									<label htmlFor="new-username">Username</label>
									<input id="new-username" data-autofocus required maxLength={64} value={creating.username} placeholder="olha" onChange={(event) => setCreating({ ...creating, username: event.target.value })} />
								</div>
								<div className="field">
									<label htmlFor="new-display">Name shown</label>
									<input id="new-display" maxLength={200} value={creating.displayName} placeholder="Same as username" onChange={(event) => setCreating({ ...creating, displayName: event.target.value })} />
								</div>
								<div className="field field-wide">
									<label htmlFor="new-email">Email <span className="hint">(optional)</span></label>
									<input id="new-email" type="email" maxLength={200} value={creating.email} onChange={(event) => setCreating({ ...creating, email: event.target.value })} />
								</div>
								<div className="field">
									<label htmlFor="new-role">Role</label>
									<select id="new-role" value={creating.role} onChange={(event) => setCreating({ ...creating, role: event.target.value })}>{(root ? ["user", "admin", "root"] : ["user"]).map((value) => <option key={value}>{value}</option>)}</select>
								</div>
								<div className="field">
									<label htmlFor="new-group">Group</label>
									<input id="new-group" required maxLength={64} value={creating.group} onChange={(event) => setCreating({ ...creating, group: event.target.value })} />
								</div>
							</div>
							<AmountField label="Starting balance" per={per} units={creating.quota} onChange={(quota) => setCreating({ ...creating, quota })} presets={[1, 5, 10, 25]} />
							<div className="field">
								<label htmlFor="new-first-password">Password <span className="hint">(optional)</span></label>
								<input id="new-first-password" type="password" autoComplete="new-password" minLength={10} maxLength={512} value={creating.password} onChange={(event) => setCreating({ ...creating, password: event.target.value })} />
								<span className="hint">Leave empty for an app account that only uses keys. At least 10 characters otherwise.</span>
							</div>
						</div>
						<div className="dialog-actions">
							<button type="button" className="btn" onClick={() => setCreating(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Adding…" : "Add user"}</button>
						</div>
					</form>
				) : null}
			</Dialog>

			<Dialog open={Boolean(bulk)} title={bulk === "group" ? "Change group" : "Add balance"} onClose={() => setBulk(null)}>
				{bulk ? (
					<form onSubmit={(event) => { event.preventDefault(); applyBulk(bulk, bulk === "credit" ? { amount: bulkAmount } : { group: bulkGroup }) }}>
						<div className="dialog-body">
							<ErrorNote message={formError} />
							{bulk === "credit" ? (
								<AmountField autoFocus label={`Add to each of ${picked.size} ${picked.size === 1 ? "account" : "accounts"}`} per={per} units={bulkAmount} onChange={setBulkAmount} presets={[1, 5, 10, 25]} hint={bulkAmount ? `${formatUsd(quotaToUsd(bulkAmount * picked.size, per))} in total.` : undefined} required />
							) : (
								<div className="field">
									<label htmlFor="bulk-group">Group</label>
									<input id="bulk-group" data-autofocus required maxLength={64} value={bulkGroup} onChange={(event) => setBulkGroup(event.target.value)} />
									<span className="hint">Decides which channels they reach and what discount they get.</span>
								</div>
							)}
						</div>
						<div className="dialog-actions">
							<button type="button" className="btn" onClick={() => setBulk(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy || (bulk === "credit" && !bulkAmount)}>Apply</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}

type OwnedKey = { _id: string; name: string; masked: string; status: string; expiresAt?: string | null; usedQuota: number }
type Row = { requestId: string; model: string; status: string; httpStatus: number; errorCode?: string; quota: number; createdAt: string }
const TABS = [["balance", "Balance"], ["profile", "Profile"], ["access", "Access"], ["activity", "Activity"]] as const

type Draft = { displayName: string; email: string; group: string; role: string; rpm: string; tpm: string }
/** A limit of zero is the gateway default, so it shows as an empty field. */
const toDraft = (user: User): Draft => ({
	displayName: user.displayName ?? "",
	email: user.email ?? "",
	group: user.group,
	role: user.role,
	rpm: user.rpmLimit ? String(user.rpmLimit) : "",
	tpm: user.tpmLimit ? String(user.tpmLimit) : "",
})

function UserSheet({ id, per, onClose, onChanged }: { id: string; per: number; onClose: () => void; onChanged: () => void }) {
	const session = useSession()
	const root = session?.role === "root"
	const confirm = useConfirm()
	const notify = useToast()
	const [tab, setTab] = useState<(typeof TABS)[number][0]>("balance")
	const [user, setUser] = useState<User | null>(null)
	const [draft, setDraft] = useState<Draft>({ displayName: "", email: "", group: "", role: "", rpm: "", tpm: "" })
	const [amount, setAmount] = useState<number | null>(null)
	const [note, setNote] = useState("")
	const [password, setPassword] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const keys = useApi<{ tokens: OwnedKey[] }>(id && tab === "access" ? `/api/admin/tokens?limit=50&userId=${id}` : null)
	const usage = useApi<{ usage: Row[] }>(id && tab === "activity" ? `/api/admin/usage?limit=15&userId=${id}` : null)

	const accept = useCallback((value: User) => {
		setUser(value)
		setDraft(toDraft(value))
	}, [])
	useEffect(() => {
		if (!id) return
		const controller = new AbortController()
		api.get<{ user: User }>("/api/admin/users/" + encodeURIComponent(id), controller.signal)
			.then((body) => accept(body.user))
			.catch((cause) => { if (!controller.signal.aborted) setError(messageOf(cause)) })
		return () => controller.abort()
	}, [id, accept])

	const self = user?._id === session?.id
	const allowed = Boolean(user && (root || user.role === "user"))
	const locked = busy || !allowed || user?.status === "deleted"

	async function run(action: () => Promise<{ user?: User } | void>, done: string, saved = false) {
		if (busy) return
		setBusy(true)
		setError("")
		try {
			const body = await action()
			if (body?.user && user && !saved) {
				// Balance and on/off changes must not throw away what is typed
				// under Profile and not saved yet.
				const before = toDraft(user), after = toDraft(body.user)
				setUser(body.user)
				setDraft((current) => {
					const next = { ...after }
					for (const key of Object.keys(after) as Array<keyof Draft>) if (current[key] !== before[key]) next[key] = current[key]
					return next
				})
			} else if (body?.user) accept(body.user)
			onChanged()
			if (done) notify(done)
		} catch (cause) {
			setError(messageOf(cause))
		} finally {
			setBusy(false)
		}
	}
	function changeBalance(sign: 1 | -1) {
		if (!amount || !user) return
		void run(async () => {
			const body = await api.post<{ user: User }>(`/api/admin/users/${user._id}/balance`, { delta: sign * amount, ...(note.trim() ? { note: note.trim().slice(0, 200) } : {}) })
			setAmount(null)
			setNote("")
			return body
		}, `${formatUsd(quotaToUsd(amount, per))} ${sign > 0 ? "added to" : "taken from"} ${user.username}.`)
	}
	async function saveProfile(event: FormEvent) {
		event.preventDefault()
		if (!user) return
		if (draft.role !== user.role && !(await confirm({ title: `Make ${user.username} ${draft.role === "admin" ? "an" : "a"} ${draft.role}?`, description: draft.role === "user" ? "They lose access to every admin page right away." : draft.role === "root" ? "Root can do everything here, including removing you." : "Admins manage users, keys, channels, prices and codes.", action: "Change role", danger: draft.role !== "user" }))) return
		void run(() => api.patch<{ user: User }>("/api/admin/users/" + user._id, {
			displayName: draft.displayName,
			email: draft.email,
			group: draft.group,
			// Empty means the gateway default, not a limit of nothing.
			rpmLimit: draft.rpm === "" ? null : Number(draft.rpm),
			tpmLimit: draft.tpm === "" ? null : Number(draft.tpm),
			...(draft.role !== user.role ? { role: draft.role } : {}),
		}), "Saved.", true)
	}
	async function toggle(on: boolean) {
		if (!user) return
		if (!on && !(await confirm({ title: `Turn off ${user.username}?`, description: "Their console access and every key they own stop working until you turn the account back on.", action: "Turn off", danger: true }))) return
		void run(() => api.patch<{ user: User }>("/api/admin/users/" + user._id, { status: on ? "enabled" : "disabled" }), `${user.username} is ${on ? "on" : "off"}.`)
	}
	async function setNewPassword(event: FormEvent) {
		event.preventDefault()
		if (!user) return
		if (self && !(await confirm({ title: "Change your own password?", description: "You will be signed out and asked to sign in with the new one.", action: "Change it" }))) return
		void run(async () => {
			await api.post(`/api/admin/users/${user._id}/password`, { password })
			setPassword("")
			if (self) window.location.assign("/login?redirect=%2Fconsole%2Fusers&changed=1")
		}, "Password set. Their other sessions were signed out.")
	}
	async function remove() {
		if (!user) return
		if (!(await confirm({ title: `Delete ${user.username}?`, description: "They can no longer sign in and their keys stop working. Usage history stays, and you can bring the account back from the Deleted filter.", action: "Delete user", danger: true }))) return
		void run(async () => {
			await api.remove("/api/admin/users/" + user._id)
			onClose()
		}, `${user.username} deleted.`)
	}

	return (
		<Dialog open={Boolean(id)} title={user ? user.displayName || user.username : "User"} className="sheet" onClose={onClose}>
			{!user ? (
				<div className="dialog-body">{error ? <ErrorNote message={error} /> : <Loading rows={5} />}</div>
			) : (
				<>
					<div className="sheet-facts">
						<Pill tone={user.role === "user" ? "idle" : "info"}>{user.role}</Pill>
						<span className="hint">@{user.username} · joined {formatDay(user.createdAt)}{user.lastLoginAt ? ` · last signed in ${formatDate(user.lastLoginAt)}` : " · never signed in"}</span>
						{!self && user.status !== "deleted" ? <Switch bare checked={user.status === "enabled"} disabled={!allowed} onChange={toggle} label={`${user.username} is on`} /> : null}
					</div>
					<div className="sheet-tabs"><Segmented label="Section" value={tab} options={TABS} onChange={setTab} /></div>
					<div className="dialog-body">
						<ErrorNote message={error} />
						{user.status === "deleted" ? (
							<Callout tone="warn">
								This account is deleted. <button type="button" className="link-button" disabled={busy || !allowed} onClick={() => toggle(true)}>Bring it back</button>
							</Callout>
						) : !allowed ? <Callout tone="info">Only root can change admin and root accounts.</Callout> : null}

						{tab === "balance" ? (
							<form onSubmit={(event) => { event.preventDefault(); changeBalance(1) }}>
								<div className="balance-now">
									<span>Balance</span>
									<strong data-empty={user.quota <= 0 || undefined}>{formatUsd(quotaToUsd(user.quota, per))}</strong>
									<small>{formatNumber(user.quota)} units · {formatUsd(quotaToUsd(user.usedQuota, per))} spent over {formatNumber(user.requestCount)} requests</small>
								</div>
								<AmountField label="Change by" per={per} units={amount} onChange={setAmount} disabled={locked} presets={[1, 5, 10, 25, 50]} />
								<div className="field">
									<label htmlFor="balance-note">Note for the audit trail <span className="hint">(optional)</span></label>
									<input id="balance-note" value={note} maxLength={200} disabled={locked} placeholder="December top-up" onChange={(event) => setNote(event.target.value)} />
								</div>
								<div className="balance-actions">
									<button type="submit" className="btn btn-primary" disabled={locked || !amount}><Plus size={16} />Add{amount ? " " + formatUsd(quotaToUsd(amount, per)) : ""}</button>
									<button type="button" className="btn" disabled={locked || !amount || amount > user.quota} onClick={() => changeBalance(-1)}><Minus size={16} />Take away</button>
								</div>
							</form>
						) : tab === "profile" ? (
							<form onSubmit={saveProfile} id="user-profile">
								<div className="form">
									<div className="field"><label htmlFor="edit-name">Name shown</label><input id="edit-name" required maxLength={200} disabled={locked} value={draft.displayName} onChange={(event) => setDraft({ ...draft, displayName: event.target.value })} /></div>
									<div className="field"><label htmlFor="edit-email">Email</label><input id="edit-email" type="email" maxLength={200} disabled={locked} value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} /></div>
									<div className="field"><label htmlFor="edit-role">Role</label><select id="edit-role" disabled={locked || !root || self} value={draft.role} onChange={(event) => setDraft({ ...draft, role: event.target.value })}>{["user", "admin", "root"].map((value) => <option key={value}>{value}</option>)}</select>{self ? <span className="hint">You cannot change your own role.</span> : null}</div>
									<div className="field"><label htmlFor="edit-group">Group</label><input id="edit-group" required maxLength={64} disabled={locked} value={draft.group} onChange={(event) => setDraft({ ...draft, group: event.target.value })} /></div>
									<div className="field"><label htmlFor="edit-rpm">Requests per minute</label><input id="edit-rpm" type="number" min={0} step={1} disabled={locked} placeholder="Gateway default" value={draft.rpm} onChange={(event) => setDraft({ ...draft, rpm: event.target.value })} /></div>
									<div className="field"><label htmlFor="edit-tpm">Tokens per minute</label><input id="edit-tpm" type="number" min={0} step={1} disabled={locked} placeholder="Gateway default" value={draft.tpm} onChange={(event) => setDraft({ ...draft, tpm: event.target.value })} /></div>
								</div>
								<div className="form-foot">
									{!self && user.status !== "deleted" ? <button type="button" className="btn btn-danger push-left" disabled={locked} onClick={remove}><Trash2 size={16} />Delete user</button> : null}
									<button type="submit" className="btn btn-primary" disabled={locked}>Save</button>
								</div>
							</form>
						) : tab === "access" ? (
							<>
								<div className="section-head"><h3>Keys</h3><Link className="btn btn-small" href={`/console/tokens?owner=${user._id}#create`}><Plus size={15} />New key</Link></div>
								{keys.loading && !keys.data ? <Loading rows={2} /> : keys.data?.tokens.length ? (
									<ul className="mini-list">
										{keys.data.tokens.map((key) => (
											<li key={key._id}><KeyRound size={16} /><span><strong>{key.name}</strong><small className="mono">{key.masked}</small></span><Money quota={key.usedQuota} per={per} /><Pill tone={keyState(key) === "expired" ? "warn" : statusTone(key.status)}>{keyState(key)}</Pill></li>
										))}
									</ul>
								) : <p className="hint">No keys. They cannot call the API yet.</p>}
								<form onSubmit={setNewPassword} className="password-form">
									<div className="field">
										<label htmlFor="set-password">Set a new console password</label>
										<div className="inline-field">
											<input id="set-password" type="password" autoComplete="new-password" minLength={10} maxLength={512} required disabled={locked} value={password} onChange={(event) => setPassword(event.target.value)} />
											<button type="submit" className="btn" disabled={locked || password.length < 10}>Set</button>
										</div>
										<span className="hint">At least 10 characters. Signs them out everywhere; keys keep working.</span>
									</div>
								</form>
							</>
						) : (
							usage.loading && !usage.data ? <Loading rows={5} /> : usage.data?.usage.length ? (
								<>
									<ul className="mini-list">
										{usage.data.usage.map((row) => (
											<li key={row.requestId}><Pill tone={httpTone(row.httpStatus)} quiet={row.httpStatus >= 200 && row.httpStatus < 300}>{row.httpStatus}</Pill><span><code>{row.model}</code><small>{row.errorCode?.replaceAll("_", " ") ?? formatDate(row.createdAt)}</small></span><Money quota={row.quota} per={per} /></li>
										))}
									</ul>
									<Link className="subtle-link" href={"/console/usage?user=" + user._id}>All of their requests</Link>
								</>
							) : <p className="hint">No requests this month.</p>
						)}
					</div>
				</>
			)}
		</Dialog>
	)
}
