"use client"
import { useState } from "react"
import type { FormEvent } from "react"
import { Gift, KeyRound, LockKeyhole, Plus, RotateCw, Trash2 } from "lucide-react"
import { Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { expiryFrom, keyState } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import { useSessionRefresh } from "../session-context.tsx"
import {
	AmountField,
	Bar,
	Callout,
	Chips,
	DataTable,
	DayChart,
	Empty,
	ErrorNote,
	Loading,
	Money,
	Panel,
	Pill,
	SecretOnce,
	StatCard,
	formatDate,
	formatNumber,
	formatUsd,
	httpTone,
	quotaToUsd,
	splitList,
	statusTone,
	useApi,
} from "../ui.tsx"
import type { Day } from "../ui.tsx"

type Key = {
	_id: string
	name: string
	masked: string
	status: string
	quota: number
	usedQuota: number
	unlimitedQuota: boolean
	allowedModels?: string[]
	expiresAt?: string | null
	createdAt?: string
}
type Recent = { requestId: string; model: string; endpoint: string; quota: number; promptTokens: number; completionTokens: number; status: string; httpStatus: number; errorCode?: string; createdAt: string }
type Account = {
	user: { quota: number; usedQuota: number; requestCount: number; group: string; hasPassword: boolean; passwordManaged: boolean }
	keys: Key[]
	summary: { requests: number; errors: number; quota: number; usd: number; daily: Day[] }
	recent: Recent[]
	canCreateKeys: boolean
	maxKeys: number
	models: string[]
	quotaPerUnit: number
	supportUrl: string
}

const NEW_KEY = { name: "", capped: false, cap: null as number | null, models: "", expiresAt: "" }

export function AccountHome({ withPassword = false }: { withPassword?: boolean }) {
	const account = useApi<Account>("/api/admin/me")
	const refreshSession = useSessionRefresh()
	const notify = useToast()
	const confirm = useConfirm()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState("")
	const [code, setCode] = useState("")
	const [secret, setSecret] = useState("")
	const [form, setForm] = useState<typeof NEW_KEY | null>(null)
	const [formError, setFormError] = useState("")
	const [password, setPassword] = useState({ current: "", next: "", again: "" })
	const [passwordError, setPasswordError] = useState("")
	const data = account.data

	async function run(action: () => Promise<unknown>, onError = setError) {
		if (busy) return
		setBusy(true)
		onError("")
		try {
			await action()
			account.reload()
		} catch (cause) {
			onError(messageOf(cause))
		} finally {
			setBusy(false)
		}
	}
	function redeem(event: FormEvent) {
		event.preventDefault()
		void run(async () => {
			const result = await api.post<{ quota: number }>("/api/admin/redeem", { code })
			setCode("")
			refreshSession()
			notify(`${formatUsd(quotaToUsd(result.quota, data?.quotaPerUnit ?? 0))} added to your balance.`)
		})
	}
	function create(event: FormEvent) {
		event.preventDefault()
		if (!form) return
		void run(async () => {
			if (form.capped && !form.cap) throw new Error("Set a limit above zero, or turn the limit off.")
			const created = await api.post<{ key: string }>("/api/admin/me/keys", {
				name: form.name,
				...(form.capped ? { quota: form.cap } : {}),
				allowedModels: splitList(form.models),
				expiresAt: expiryFrom(form.expiresAt, true),
			})
			setForm(null)
			setSecret(created.key)
		}, setFormError)
	}
	async function rotate(key: Key) {
		if (!(await confirm({ title: `Replace ${key.name}?`, description: "The current key stops working at once. The new one is shown a single time, with the same limits.", action: "Replace key", danger: true }))) return
		void run(async () => {
			const rotated = await api.post<{ key: string }>(`/api/admin/me/keys/${key._id}/rotate`)
			setSecret(rotated.key)
		})
	}
	async function remove(key: Key) {
		if (!(await confirm({ title: `Delete ${key.name}?`, description: "Anything still using this key loses access right away. This cannot be undone.", action: "Delete key", danger: true }))) return
		void run(async () => {
			await api.remove(`/api/admin/me/keys/${key._id}`)
			notify(`${key.name} deleted.`)
		})
	}
	function changePassword(event: FormEvent) {
		event.preventDefault()
		if (password.next !== password.again) {
			setPasswordError("The two new passwords do not match.")
			return
		}
		void run(async () => {
			await api.post("/api/admin/me/password", { current: password.current, password: password.next })
			// Every session of this account just ended, this one included.
			window.location.assign("/login?redirect=%2Fconsole%2Faccount&changed=1")
		}, setPasswordError)
	}

	if (!data) return account.loading ? <Loading rows={6} /> : <ErrorNote message={account.error} retry={account.reload} />
	const per = data.quotaPerUnit
	return (
		<>
			<ErrorNote message={error || account.error} />
			{secret ? <SecretOnce label="Your new key" value={secret} onDone={() => setSecret("")} /> : null}
			{data.user.quota <= 0 ? (
				<Callout tone="warn">
					Your balance is empty, so requests are refused. Redeem a code below{data.supportUrl ? <> or <a className="link" href={data.supportUrl} target="_blank" rel="noreferrer noopener">ask for a top-up</a></> : " or ask an administrator for a top-up"}.
				</Callout>
			) : null}
			<div className="cards cards-three section">
				<StatCard label="Balance" value={<Money quota={data.user.quota} per={per} />} sub={`${formatNumber(data.user.quota)} quota units`} />
				<StatCard label="Spent this month" value={<Money quota={data.summary.quota} per={per} />} sub={`${formatNumber(data.summary.requests)} requests, ${formatNumber(data.summary.errors)} failed`} />
				<StatCard label="Spent in total" value={<Money quota={data.user.usedQuota} per={per} />} sub={`${formatNumber(data.user.requestCount)} requests`} />
			</div>
			<section className="section">
				<Panel>
					<form className="redeem" onSubmit={redeem}>
						<Gift size={22} aria-hidden="true" />
						<div className="field">
							<label htmlFor="redeem-code">Have a credit code?</label>
							<input id="redeem-code" className="mono" value={code} onChange={(event) => setCode(event.target.value)} placeholder="XXXXXXXXXXXXXXXXXXXX" autoComplete="off" spellCheck={false} maxLength={64} required />
						</div>
						<button className="btn btn-primary" type="submit" disabled={busy || !code.trim()}>Redeem</button>
					</form>
				</Panel>
			</section>
			<section className="section">
				<Panel
					title="Your keys"
					actions={data.canCreateKeys ? (
						<button className="btn btn-small btn-primary" type="button" onClick={() => { setForm(NEW_KEY); setFormError("") }} disabled={data.keys.length >= data.maxKeys}>
							<Plus size={15} />
							New key
						</button>
					) : undefined}
				>
					{data.keys.length ? (
						<DataTable
							label="Your keys"
							rows={data.keys}
							rowKey={(key) => key._id}
							resting={(key) => keyState(key) !== "on"}
							columns={[
								{ key: "name", label: "Key", render: (key) => <><strong>{key.name}</strong><span className="hint mono">{key.masked}</span></> },
								{ key: "models", label: "Models", render: (key) => <Chips items={key.allowedModels ?? []} empty="Any model" max={2} /> },
								{ key: "spent", label: "Spent", render: (key) => <KeyBudget row={key} per={per} /> },
								{ key: "state", label: "State", render: (key) => <><Pill tone={keyState(key) === "expired" ? "warn" : statusTone(key.status)} dot quiet={keyState(key) === "on"}>{keyState(key)}</Pill>{key.expiresAt ? <span className="hint">{keyState(key) === "expired" ? "Expired" : "Until"} {formatDate(key.expiresAt)}</span> : null}</> },
								{ key: "do", label: "", plain: true, num: true, render: (key) => (
									<div className="row-actions">
										<button className="icon-btn" type="button" title="Replace key" aria-label={`Replace ${key.name}`} disabled={busy} onClick={() => rotate(key)}><RotateCw size={17} /></button>
										<button className="icon-btn icon-danger" type="button" title="Delete key" aria-label={`Delete ${key.name}`} disabled={busy} onClick={() => remove(key)}><Trash2 size={17} /></button>
									</div>
								) },
							]}
						/>
					) : (
						<Empty spot="key" cat="cream">
							<h3>No keys yet</h3>
							<p>{data.canCreateKeys ? "Create one for each app, so you can replace or remove it on its own." : "An administrator creates keys here. Ask them for one."}</p>
							{data.canCreateKeys ? <button type="button" className="btn btn-primary" onClick={() => { setForm(NEW_KEY); setFormError("") }}><KeyRound size={16} />Create your first key</button> : null}
						</Empty>
					)}
				</Panel>
			</section>
			{data.summary.requests ? (
				<section className="section"><Panel title="This month, day by day"><DayChart days={data.summary.daily} per={per} /></Panel></section>
			) : null}
			{data.recent.length ? (
				<section className="section">
					<Panel title="Latest requests">
						<DataTable
							label="Your latest requests"
							rows={data.recent}
							rowKey={(row) => row.requestId}
							columns={[
								{ key: "model", label: "Model", render: (row) => <><code>{row.model}</code><span className="hint">{formatDate(row.createdAt)}</span></> },
								{ key: "tokens", label: "Tokens", num: true, render: (row) => `${formatNumber(row.promptTokens)} in, ${formatNumber(row.completionTokens)} out` },
								{ key: "cost", label: "Cost", num: true, render: (row) => <Money quota={row.quota} per={per} /> },
								{ key: "result", label: "Result", render: (row) => <Pill tone={httpTone(row.httpStatus)} quiet={row.status === "success"} dot={row.status === "success"}>{row.status === "success" ? "ok" : row.errorCode?.replaceAll("_", " ") ?? row.httpStatus}</Pill> },
							]}
						/>
					</Panel>
				</section>
			) : null}
			{withPassword && !data.user.passwordManaged ? (
				<section className="section">
					<Panel title={data.user.hasPassword ? "Change password" : "Set a password"} note="Signs you out everywhere">
						<form className="form" onSubmit={changePassword}>
							{data.user.hasPassword ? (
								<div className="field field-wide">
									<label htmlFor="pw-current">Current password</label>
									<input id="pw-current" type="password" autoComplete="current-password" required value={password.current} onChange={(event) => setPassword({ ...password, current: event.target.value })} />
								</div>
							) : null}
							<div className="field">
								<label htmlFor="pw-next">New password</label>
								<input id="pw-next" type="password" autoComplete="new-password" minLength={10} maxLength={512} required value={password.next} onChange={(event) => setPassword({ ...password, next: event.target.value })} />
								<span className="hint">At least 10 characters.</span>
							</div>
							<div className="field">
								<label htmlFor="pw-again">New password again</label>
								<input id="pw-again" type="password" autoComplete="new-password" minLength={10} maxLength={512} required value={password.again} onChange={(event) => setPassword({ ...password, again: event.target.value })} />
							</div>
							{passwordError ? <div className="field-wide"><ErrorNote message={passwordError} /></div> : null}
							<div className="form-foot"><button className="btn btn-primary" type="submit" disabled={busy}><LockKeyhole size={16} />Save password</button></div>
						</form>
					</Panel>
				</section>
			) : null}
			<Dialog open={Boolean(form)} title="New key" onClose={() => setForm(null)}>
				{form ? (
					<form onSubmit={create}>
						<div className="dialog-body">
							<ErrorNote message={formError} />
							<div className="field">
								<label htmlFor="own-name">What is it for?</label>
								<input id="own-name" data-autofocus required maxLength={120} placeholder="my-discord-bot" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
							</div>
							<label className="check">
								<input type="checkbox" checked={form.capped} onChange={(event) => setForm({ ...form, capped: event.target.checked })} />
								Limit how much this key may spend
							</label>
							{form.capped ? <AmountField label="Spending limit" per={per} units={form.cap} onChange={(cap) => setForm({ ...form, cap })} presets={[1, 5, 10]} /> : null}
							<div className="field">
								<label htmlFor="own-models">Only these models <span className="hint">(optional)</span></label>
								<input id="own-models" list="own-model-list" value={form.models} placeholder="Any model" onChange={(event) => setForm({ ...form, models: event.target.value })} />
								<datalist id="own-model-list">{data.models.map((model) => <option key={model} value={model} />)}</datalist>
								<span className="hint">Separate several with commas.</span>
							</div>
							<div className="field">
								<label htmlFor="own-expiry">Expires <span className="hint">(optional)</span></label>
								<input id="own-expiry" type="datetime-local" value={form.expiresAt} onChange={(event) => setForm({ ...form, expiresAt: event.target.value })} />
							</div>
						</div>
						<div className="dialog-actions">
							<button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>Create key</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}

/** Spend against a cap. `quota` is what is left, so the total is both together. */
export function KeyBudget({ row, per }: { row: { quota: number; usedQuota: number; unlimitedQuota?: boolean }; per: number }) {
	if (row.unlimitedQuota)
		return <><Money quota={row.usedQuota} per={per} /><span className="hint">no limit of its own</span></>
	return (
		<div className="budget">
			<span><Money quota={row.usedQuota} per={per} /> of <Money quota={row.usedQuota + row.quota} per={per} /></span>
			<Bar value={row.usedQuota} total={row.usedQuota + row.quota} limit />
		</div>
	)
}
