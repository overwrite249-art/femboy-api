"use client"
import { useEffect, useRef, useState } from "react"
import type { FormEvent } from "react"
import { Link2, Pencil, RotateCcw, Save, ShieldCheck, Unlink } from "lucide-react"
import {
	CopyButton,
	ThemePicker,
	useConfirm,
	useTheme,
	useToast,
} from "../../components/interface.tsx"
import {
	PREFERENCE_OPTIONS,
	resetPreferences,
	setPreference,
	usePreferences,
} from "../../components/preferences.tsx"
import type { PreferenceName } from "../../components/preferences.tsx"
import { PROVIDER_TINT, ProviderIcon } from "../../components/provider-icons.tsx"
import { Cat } from "../../components/cats.tsx"
import { linkError } from "../../../lib/console/sign-in-errors.ts"
import { api, messageOf } from "../api.ts"
import { useSession } from "../session-context.tsx"
import {
	Callout,
	Empty,
	ErrorNote,
	Loading,
	PageHeader,
	Panel,
	RefreshButton,
	useApi,
} from "../ui.tsx"
type Setting = { key: string; value: unknown }

type SignInProvider = {
	id: string
	label: string
	enabled: boolean
	linked?: boolean
	callbackUrl?: string
	env?: string[]
}

const SWATCHES: Record<string, string> = {
	berry: "#c41a52",
	lavender: "#8b6fe0",
	mint: "#2f9e76",
	peach: "#e9783c",
	sky: "#3b82e0",
	plum: "#a83388",
	mono: "#34304f",
}

const PREFERENCE_ROWS: Array<{ name: PreferenceName; title: string; hint: string }> = [
	{ name: "accent", title: "Accent colour", hint: "Buttons, links, highlights and the welcome banner." },
	{ name: "text", title: "Text size", hint: "Scales the whole interface." },
	{ name: "density", title: "Density", hint: "Compact fits more rows on screen." },
	{ name: "corners", title: "Corners", hint: "How rounded cards, buttons and fields are." },
	{ name: "stitching", title: "Stitching", hint: "The dashed sewn edges on cards and dividers." },
	{ name: "cats", title: "Cats", hint: "Lively cats hop around; calm ones just sit there." },
	{ name: "motion", title: "Motion", hint: "Reduced turns off animation everywhere, cats included." },
	{ name: "effects", title: "Effects", hint: "All of them is the default and turns its own sharpness down when it has to. Light swaps the 3D for flat drawings and drops blur, shadows and looping motion. Automatic picks one of the two from this device's speed." },
	{ name: "numbers", title: "Numbers", hint: "How counts and quota balances are written." },
	{ name: "dates", title: "Dates", hint: "Timestamps in logs, keys and the audit trail." },
]

function AppearanceSettings() {
	const prefs = usePreferences()
	const { resetTheme } = useTheme()
	return (
		<div className="pref-grid">
			<div className="pref-row">
				<div>
					<h3>Theme</h3>
					<p className="hint">Light, dark, or follow your system.</p>
				</div>
				<ThemePicker />
			</div>
			{PREFERENCE_ROWS.map((row) => (
				<div className="pref-row" key={row.name}>
					<div>
						<h3 id={`pref-${row.name}`}>{row.title}</h3>
						<p className="hint">{row.hint}</p>
					</div>
					<div className="pref-choices" role="group" aria-labelledby={`pref-${row.name}`}>
						{PREFERENCE_OPTIONS[row.name].map(([value, label]) => (
							<button
								key={value}
								type="button"
								className="pref-choice"
								aria-pressed={prefs[row.name] === value}
								onClick={() => setPreference(row.name, value as never)}
							>
								{row.name === "accent" ? (
									<span className="pref-swatch" style={{ backgroundColor: SWATCHES[value] }} />
								) : null}
								{label}
							</button>
						))}
					</div>
				</div>
			))}
			<div className="pref-foot">
				<p className="hint">
					Saved in this browser only. API keys and session tokens are never
					stored in localStorage.
				</p>
				<button className="btn btn-small" type="button" onClick={() => { resetPreferences(); resetTheme() }}>
					<RotateCcw size={14} />
					Reset appearance
				</button>
			</div>
		</div>
	)
}

function SignInMethods({ role }: { role?: string }) {
	const notify = useToast()
	const confirm = useConfirm()
	const [providers, setProviders] = useState<SignInProvider[] | null>(null)
	const [error, setError] = useState("")
	const [notice, setNotice] = useState("")
	const [reload, setReload] = useState(0)
	useEffect(() => {
		let cancelled = false
		api.get<{ providers?: SignInProvider[] }>("/api/auth/providers")
			.then((body) => {
				if (!cancelled) setProviders(body.providers ?? [])
			})
			.catch((cause: unknown) => {
				if (!cancelled) setError("Sign-in methods could not be loaded. " + messageOf(cause))
			})
		return () => {
			cancelled = true
		}
	}, [reload])
	useEffect(() => {
		const url = new URL(window.location.href)
		const linked = url.searchParams.get("linked"), failed = url.searchParams.get("link_error")
		if (!linked && !failed) return
		if (linked) notify(`Linked ${linked}. You can now sign in with it.`)
		if (failed) {
			notify(linkError(failed), "bad")
			setNotice(linkError(failed))
		}
		// Said once: reloading the page must not announce it again.
		url.searchParams.delete("linked")
		url.searchParams.delete("link_error")
		history.replaceState(null, "", url.pathname + url.search)
	}, [notify])
	async function unlink(provider: SignInProvider) {
		if (
			!(await confirm({
				title: `Unlink ${provider.label}?`,
				description: `You will no longer be able to sign in to this account with ${provider.label}.`,
				action: "Unlink",
				danger: true,
			}))
		)
			return
		setError("")
		try {
			await api.post("/api/auth/unlink", { provider: provider.id })
			notify(`${provider.label} unlinked.`)
			setReload((value) => value + 1)
		} catch (cause) {
			setError(messageOf(cause))
		}
	}
	const operator = role === "admin" || role === "root"
	const shown = (providers ?? []).filter((provider) => provider.enabled || operator)
	const renderRow = (provider: SignInProvider) => (
						<div className="provider-row" key={provider.id} data-enabled={provider.enabled}>
							<span className="oauth-mark" style={{ ["--brand" as string]: PROVIDER_TINT[provider.id] ?? "var(--accent)" }}>
								<ProviderIcon id={provider.id} size={20} />
							</span>
							<div className="provider-meta">
								<strong>{provider.label}</strong>
								{provider.enabled ? (
									<span className="hint">{provider.linked ? "Linked to your account" : "Available"}</span>
								) : (
									<span className="hint">
										Not configured. Set <code>{provider.env?.[0]}</code> and{" "}
										<code>{provider.env?.[1]}</code> in Vercel.
									</span>
								)}
								{operator && provider.callbackUrl ? (
									<div className="hint">
										Callback: <code>{provider.callbackUrl}</code>
									</div>
								) : null}
							</div>
							<div className="provider-actions">
								{operator && provider.callbackUrl ? (
									<CopyButton value={provider.callbackUrl} label="Copy callback" />
								) : null}
								{provider.enabled && provider.linked ? (
									<button className="btn btn-small" type="button" onClick={() => unlink(provider)}>
										<Unlink size={14} />
										Unlink
									</button>
								) : provider.enabled ? (
									<a className="btn btn-small btn-primary" href={`/api/auth/${provider.id}?link=1`}>
										<Link2 size={14} />
										Link
									</a>
								) : null}
							</div>
						</div>
)
	return (
		<>
			<ErrorNote message={error || notice} />
			{!providers ? (
				error ? null : <Loading rows={3} />
			) : !shown.length ? (
				<p className="hint">No sign-in providers are configured on this deployment.</p>
			) : (
				<div className="provider-list">
					{shown.filter((provider) => provider.enabled).map(renderRow)}
					{shown.some((provider) => !provider.enabled) ? (
						<details className="provider-more">
							<summary>
								{shown.filter((provider) => !provider.enabled).length} more providers you can turn on
							</summary>
							<div className="provider-list">
								{shown.filter((provider) => !provider.enabled).map(renderRow)}
							</div>
						</details>
					) : null}
				</div>
			)}
		</>
	)
}
export default function SettingsPage() {
	const user = useSession()
	const staff = user?.role === "admin" || user?.role === "root"
	// Stored configuration is an administrator surface; members only get
	// their own appearance and sign-in methods.
	const list = useApi<{ settings: Setting[] }>(staff ? "/api/admin/settings" : null)
	const confirm = useConfirm()
	const notify = useToast()
	const pending = useRef(false)
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [form, setForm] = useState({ key: "", value: "" })
	async function save(event: FormEvent) {
		event.preventDefault()
		if (pending.current) return
		if (
			!(await confirm({
				title: "Save this setting?",
				description:
					"Stored settings are readable by every administrator. Do not save passwords, API keys, connection strings, or other secrets here.",
				action: "Save setting",
			}))
		)
			return
		pending.current = true
		setBusy(true)
		setError("")
		let parsed: unknown = form.value
		try {
			parsed = JSON.parse(form.value)
		} catch {
			/* Plain text values are allowed. */
		}
		try {
			await api.post("/api/admin/settings", { key: form.key, value: parsed })
			setForm({ key: "", value: "" })
			list.reload()
			notify("Setting saved.")
		} catch (cause) {
			setError(messageOf(cause))
		} finally {
			pending.current = false
			setBusy(false)
		}
	}
	const rows = list.data?.settings ?? []
	return (
		<>
			<PageHeader
				eyebrow="system"
				title="Preferences"
				description={staff ? "How the console looks to you, how you sign in, and any extra stored values." : "How the console looks to you, and how you sign in."}
				actions={staff ? <RefreshButton onClick={list.reload} loading={list.loading} /> : undefined}
			/>
			<ErrorNote message={error || list.error} />
			<section className="section" style={{ position: "relative" }}>
				<Cat className="cat-on-settings" pose="sit" color="lavender" />
				<Panel title="Appearance" note="This browser only">
					<AppearanceSettings />
				</Panel>
			</section>
			<div className="split section">
				<Panel title="Sign-in methods" note="OAuth and OpenID Connect">
					<SignInMethods role={user?.role} />
				</Panel>
				<Panel title="Signed-in account" note="Current session">
					<dl className="detail-list">
						{[
							["Username", user?.username],
							["Role", user?.role],
							["Routing group", user?.group],
							["Authentication", "Console session"],
						].map(([label, value]) => (
							<div key={label}>
								<dt>{label}</dt>
								<dd>{value ?? "—"}</dd>
							</div>
						))}
					</dl>
					<p className="privacy-note">
						<ShieldCheck size={16} />
						Your password and balance are on the My account page.
					</p>
				</Panel>
			</div>
			{staff ? (
				<>
			<section className="section">
				<Panel title="Stored configuration" note="Not environment variables">
					{!list.data ? (
						list.loading ? <Loading /> : <p className="hint">The stored values could not be loaded.</p>
					) : !rows.length ? (
						<Empty>
							<h3>No stored settings</h3>
							<p>
								No settings have been stored in this table. Environment
								variables and built-in defaults remain separate.
							</p>
						</Empty>
					) : (
						<div
							className="table-wrap"
							role="region"
							tabIndex={0}
							aria-label="Settings table, scroll for more columns"
						>
							<table>
								<thead>
									<tr>
										<th>Setting</th>
										<th>Value</th>
										<th>
											<span className="sr-only">Edit</span>
										</th>
									</tr>
								</thead>
								<tbody>
									{rows.map((row) => (
										<tr key={row.key}>
											<td className="mono">{row.key}</td>
											<td>
												<code className="setting-value">
													{JSON.stringify(row.value)}
												</code>
											</td>
											<td>
												<button
													className="btn btn-small"
													type="button"
													onClick={() => {
														setForm({
															key: row.key,
															value: JSON.stringify(row.value) ?? "",
														})
														setTimeout(
															() =>
																document.getElementById("setting-key")?.focus(),
															0,
														)
													}}
												>
													<Pencil size={14} />
													Edit
												</button>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
				</Panel>
			</section>
			<section className="section">
				<Panel title="Set a non-secret value" note="Advanced">
					<form className="form" onSubmit={save}>
						<div className="field">
							<label htmlFor="setting-key">Setting key</label>
							<input
								id="setting-key"
								value={form.key}
								onChange={(event) =>
									setForm((current) => ({
										...current,
										key: event.target.value,
									}))
								}
								maxLength={120}
								required
								placeholder="Setting name"
							/>
						</div>
						<div className="field">
							<label htmlFor="setting-value">Value</label>
							<input
								id="setting-value"
								value={form.value}
								onChange={(event) =>
									setForm((current) => ({
										...current,
										value: event.target.value,
									}))
								}
								maxLength={20000}
								placeholder="JSON or plain text"
							/>
							<span className="hint">
								JSON is parsed when valid; otherwise saved as text. Only
								settings read by the gateway affect behavior.
							</span>
						</div>
						<div className="form-foot">
							<span className="hint">
								Saving an existing key replaces its value.
							</span>
							<button
								className="btn"
								type="button"
								disabled={busy}
								onClick={() => setForm({ key: "", value: "" })}
							>
								Clear
							</button>
							<button className="btn btn-primary" type="submit" disabled={busy}>
								<Save size={16} />
								{busy ? "Saving…" : "Save setting"}
							</button>
						</div>
					</form>
				</Panel>
			</section>
			<Callout tone="warn">
				Server secrets belong in your hosting provider’s environment settings,
				never in this table. Changes here do not update Vercel environment
				variables or rotate server secrets.
			</Callout>
				</>
			) : null}
		</>
	)
}
