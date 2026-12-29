"use client"
import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import Link from "next/link"
import { KeyRound, Pencil, Plus, RotateCw, Trash2 } from "lucide-react"
import { Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { expiryFrom, keyState } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import { KeyBudget } from "../account/home.tsx"
import {
	AmountField,
	Chips,
	DataTable,
	Empty,
	ErrorNote,
	Loading,
	PageHeader,
	Pager,
	Panel,
	PersonOptions,
	Pill,
	RefreshButton,
	SearchInput,
	SecretOnce,
	Segmented,
	Switch,
	formatDay,
	splitList,
	statusTone,
	useApi,
	useParam,
	usePeople,
	useSettled,
	withQuery,
} from "../ui.tsx"

type Token = {
	_id: string
	userId: string
	owner?: string
	name: string
	masked: string
	status: string
	quota: number
	usedQuota: number
	unlimitedQuota?: boolean
	allowedModels?: string[]
	allowedIps?: string[]
	expiresAt?: string | null
	createdAt?: string
	accessedAt?: string
}
type Form = { id: string; userId: string; name: string; capped: boolean; cap: number | null; was: number | null; models: string; ips: string; expiresAt: string }
const BLANK: Form = { id: "", userId: "", name: "", capped: false, cap: null, was: null, models: "", ips: "", expiresAt: "" }
const SIZE = 50

/** ISO time to the local "YYYY-MM-DDTHH:mm" a datetime-local input wants. */
function toLocalInput(value?: string | null): string {
	if (!value) return ""
	const date = new Date(value)
	return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export default function TokensPage() {
	const [query, setQuery] = useParam("q")
	const [owner, setOwner] = useParam("owner")
	const [status, setStatus] = useState<"all" | "enabled" | "disabled" | "expired">("all")
	const [page, setPage] = useState(0)
	const search = useSettled(query)
	useEffect(() => setPage(0), [search, status, owner])
	const list = useApi<{ tokens: Token[]; total: number; quotaPerUnit: number }>(
		withQuery("/api/admin/tokens", { limit: SIZE, skip: page * SIZE, q: search, status, userId: owner }),
		{ keep: true },
	)
	const people = usePeople()
	const served = useApi<{ models: string[] }>("/api/admin/models")
	const confirm = useConfirm()
	const notify = useToast()
	const [form, setForm] = useState<Form | null>(null)
	const [formError, setFormError] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [secret, setSecret] = useState("")

	useEffect(() => {
		const open = () => {
			if (window.location.hash !== "#create") return
			setForm({ ...BLANK, userId: new URLSearchParams(window.location.search).get("owner") ?? "" })
			setFormError("")
			history.replaceState(null, "", window.location.pathname + window.location.search)
		}
		open()
		window.addEventListener("hashchange", open)
		return () => window.removeEventListener("hashchange", open)
	}, [])

	async function run(action: () => Promise<unknown>, done = "", onError = setError) {
		if (busy) return
		setBusy(true)
		onError("")
		try {
			await action()
			list.reload()
			if (done) notify(done)
		} catch (cause) {
			onError(messageOf(cause))
		} finally {
			setBusy(false)
		}
	}
	function save(event: FormEvent) {
		event.preventDefault()
		if (!form) return
		void run(async () => {
			if (form.capped && form.cap === null) throw new Error("Enter how much this key may still spend, or turn the limit off.")
			const body = {
				name: form.name,
				unlimitedQuota: !form.capped,
				// What is left keeps shrinking while the form is open. Sent back
				// unchanged, it would hand out again what was spent meanwhile.
				...(form.capped && form.cap !== form.was ? { quota: form.cap } : {}),
				allowedModels: splitList(form.models),
				allowedIps: splitList(form.ips),
				expiresAt: expiryFrom(form.expiresAt, !form.id),
			}
			if (form.id) {
				const { token } = await api.patch<{ token: Token }>("/api/admin/tokens/" + form.id, body)
				// Extending a key that ran out does not turn it on again.
				notify(token.status === "enabled" ? "Key saved." : "Key saved. It is still off; turn it on in the list to use it.")
			} else {
				if (form.capped && !form.cap) throw new Error("A limit of zero would refuse every request.")
				const created = await api.post<{ key: string }>("/api/admin/tokens", { ...body, userId: form.userId })
				setSecret(created.key)
			}
			setForm(null)
		}, "", setFormError)
	}
	async function rotate(token: Token) {
		if (!(await confirm({ title: `Replace ${token.name}?`, description: "The current key stops working at once. The new one is shown a single time, with the same limits.", action: "Replace key", danger: true }))) return
		void run(async () => {
			const rotated = await api.post<{ key: string }>(`/api/admin/tokens/${token._id}/rotate`)
			setForm(null)
			setSecret(rotated.key)
		})
	}
	async function remove(token: Token) {
		if (!(await confirm({ title: `Delete ${token.name}?`, description: "Anything still using this key loses access right away. Past usage stays in the log.", action: "Delete key", danger: true }))) return
		void run(async () => {
			await api.remove("/api/admin/tokens/" + token._id)
			setForm(null)
		}, `${token.name} deleted.`)
	}
	function edit(token: Token) {
		setFormError("")
		setForm({
			id: token._id,
			userId: token.userId,
			name: token.name,
			capped: !token.unlimitedQuota,
			cap: token.unlimitedQuota ? null : token.quota,
			was: token.unlimitedQuota ? null : token.quota,
			models: (token.allowedModels ?? []).join(", "),
			ips: (token.allowedIps ?? []).join(", "),
			expiresAt: toLocalInput(token.expiresAt),
		})
	}
	const rows = list.data?.tokens ?? []
	const per = list.data?.quotaPerUnit ?? 500_000
	const editing = form?.id ? rows.find((token) => token._id === form.id) : undefined
	const filtered = Boolean(search || owner || status !== "all")
	const set = (patch: Partial<Form>) => setForm((current) => (current ? { ...current, ...patch } : current))

	return (
		<>
			<PageHeader
				eyebrow="manage"
				title="API keys"
				description="What apps use to call the gateway. Give each app its own key, so you can limit or replace one without touching the rest."
				actions={
					<>
						<RefreshButton onClick={list.reload} loading={list.loading} />
						<button className="btn btn-primary" type="button" onClick={() => { setForm({ ...BLANK, userId: owner }); setFormError("") }}>
							<Plus size={16} />
							New key
						</button>
					</>
				}
			/>
			<ErrorNote message={error || list.error} />
			{secret ? <SecretOnce label="This key" value={secret} onDone={() => setSecret("")} /> : null}
			<Panel>
				<div className="toolbar">
					<SearchInput value={query} onChange={setQuery} placeholder="Key name, owner or last characters…" />
					<Segmented label="Filter by state" value={status} onChange={setStatus} options={[["all", "All"], ["enabled", "On"], ["disabled", "Off"], ["expired", "Expired"]]} />
					<span className="filter-control">
						<select aria-label="Filter by owner" value={owner} onChange={(event) => setOwner(event.target.value)}>
							<option value="">All owners</option>
							<PersonOptions people={people} value={owner} name={rows.find((token) => token.userId === owner)?.owner} />
						</select>
					</span>
				</div>
				{!list.data || (list.loading && !rows.length) ? (
					list.loading ? <Loading rows={5} /> : null
				) : rows.length ? (
					<DataTable
						label="API keys"
						rows={rows}
						busy={list.loading}
						rowKey={(token) => token._id}
						openLabel={(token) => token.name}
						onOpen={edit}
						resting={(token) => keyState(token) !== "on"}
						columns={[
							{ key: "name", label: "Key", render: (token) => <><strong>{token.name}</strong><span className="hint mono">{token.masked}</span></> },
							{ key: "on", label: "On", render: (token) => (
								<div className="state-cell">
									<Switch bare checked={token.status === "enabled"} label={`${token.name} is on`} onChange={(on) => run(() => api.patch("/api/admin/tokens/" + token._id, { status: on ? "enabled" : "disabled" }), `${token.name} is ${on ? "on" : "off"}.`)} />
									{keyState(token) === "expired" ? <Pill tone="warn">expired</Pill> : null}
								</div>
							) },
							{ key: "owner", label: "Owner", render: (token) => <Link className="link" href={"/console/users?open=" + token.userId}>{token.owner ?? "deleted user"}</Link> },
							{ key: "spent", label: "Spent", render: (token) => <KeyBudget row={token} per={per} /> },
							{ key: "models", label: "Models", render: (token) => <Chips items={token.allowedModels ?? []} empty="Any model" max={2} /> },
							{ key: "seen", label: "Created", render: (token) => <>{formatDay(token.createdAt)}{token.expiresAt ? <span className="hint">{keyState(token) === "expired" ? "expired" : "expires"} {formatDay(token.expiresAt)}</span> : null}</> },
							{ key: "edit", label: "", plain: true, num: true, render: (token) => (
								<div className="row-actions">
									<button className="icon-btn" type="button" title="Replace key" aria-label={`Replace ${token.name}`} disabled={busy} onClick={() => rotate(token)}><RotateCw size={16} /></button>
									<button className="icon-btn" type="button" title="Edit" aria-label={`Edit ${token.name}`} onClick={() => edit(token)}><Pencil size={16} /></button>
								</div>
							) },
						]}
					/>
				) : (
					<Empty spot={filtered ? "box" : "key"} cat={filtered ? "grey" : "cream"}>
						<h3>{filtered ? "Nothing matches" : "No keys yet"}</h3>
						<p>{filtered ? "Try another search, state or owner." : "Create one for each app. The full key is shown once."}</p>
						{filtered ? (
							<button className="btn btn-small" type="button" onClick={() => { setQuery(""); setOwner(""); setStatus("all") }}>Clear filters</button>
						) : (
							<button className="btn btn-primary" type="button" onClick={() => { setForm(BLANK); setFormError("") }}><KeyRound size={16} />Create your first key</button>
						)}
					</Empty>
				)}
				{list.data ? <Pager page={page} size={SIZE} total={list.data.total} loading={list.loading} onPage={setPage} noun={list.data.total === 1 ? "key" : "keys"} /> : null}
			</Panel>

			<Dialog open={Boolean(form)} title={form?.id ? "Edit key" : "New key"} className="sheet" onClose={() => setForm(null)}>
				{form ? (
					<form onSubmit={save} autoComplete="off">
						<div className="dialog-body">
							<ErrorNote message={formError} />
							{editing ? (
								<div className="sheet-facts">
									<Pill tone={keyState(editing) === "expired" ? "warn" : statusTone(editing.status)} dot>{keyState(editing)}</Pill>
									<code>{editing.masked}</code>
									<span className="hint">owned by {editing.owner ?? "a deleted user"}</span>
								</div>
							) : (
								<div className="field">
									<label htmlFor="key-owner">Whose balance does it spend?</label>
									<select id="key-owner" data-autofocus={!form.userId || undefined} required value={form.userId} onChange={(event) => set({ userId: event.target.value })}>
										<option value="">Choose a person</option>
										<PersonOptions full people={people} value={form.userId} name={rows.find((token) => token.userId === form.userId)?.owner} />
									</select>
								</div>
							)}
							<div className="field">
								<label htmlFor="key-name">What is it for?</label>
								<input id="key-name" data-autofocus={Boolean(form.userId && !form.id) || undefined} required maxLength={120} placeholder="discord bot, production" value={form.name} onChange={(event) => set({ name: event.target.value })} />
							</div>
							<Switch checked={form.capped} onChange={(capped) => set({ capped })} label="Limit how much it may spend" hint="Off: only the owner's balance limits it." />
							{form.capped ? <AmountField label={form.id ? "Left to spend" : "Spending limit"} per={per} units={form.cap} onChange={(cap) => set({ cap })} presets={[1, 5, 10, 25]} hint={form.id ? "Sets what remains from now on. What it already spent is not affected." : undefined} /> : null}
							<div className="field">
								<label htmlFor="key-models">Only these models</label>
								<input id="key-models" list="key-model-list" value={form.models} placeholder="Any model" onChange={(event) => set({ models: event.target.value })} />
								<datalist id="key-model-list">{(served.data?.models ?? []).map((model) => <option key={model} value={model} />)}</datalist>
								<span className="hint">Separate with commas. Empty allows everything the owner's group can reach.</span>
							</div>
							<div className="form">
								<div className="field">
									<label htmlFor="key-expiry">Expires</label>
									<input id="key-expiry" type="datetime-local" value={form.expiresAt} onChange={(event) => set({ expiresAt: event.target.value })} />
									<span className="hint">Your local time. Empty means never.</span>
								</div>
								<div className="field">
									<label htmlFor="key-ips">Only from these addresses</label>
									<input id="key-ips" value={form.ips} placeholder="203.0.113.7, 198.51.100.0/24" onChange={(event) => set({ ips: event.target.value })} />
								</div>
							</div>
							{editing ? (
								<div className="sheet-links">
									<button type="button" className="btn btn-small" disabled={busy} onClick={() => rotate(editing)}><RotateCw size={15} />Replace key</button>
									<Link className="btn btn-small" href={"/console/usage?token=" + editing._id}>See its requests</Link>
								</div>
							) : null}
						</div>
						<div className="dialog-actions">
							{editing ? <button type="button" className="btn btn-danger push-left" disabled={busy} onClick={() => remove(editing)}><Trash2 size={16} />Delete</button> : null}
							<button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : form.id ? "Save" : "Create key"}</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}
