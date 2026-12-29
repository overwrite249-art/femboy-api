"use client"

/**
 * Site settings: everything an operator can change about the public site and
 * sign-up without a redeploy. The server validates every field again
 * (lib/site/settings.ts); this page only shapes the form.
 */

import { useEffect, useRef, useState } from "react"
import type { FormEvent, ReactNode } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Eye, Megaphone, RotateCcw, Save, Sparkles, UserPlus, Wrench } from "lucide-react"
import { useConfirm, useToast } from "../../components/interface.tsx"
import { Cat } from "../../components/cats.tsx"
import { api, messageOf } from "../api.ts"
import { useSession } from "../session-context.tsx"
import { AmountField, Callout, ErrorNote, Loading, PageHeader, Panel, RefreshButton, useApi } from "../ui.tsx"
import { changedFields, keepEdits } from "../../../lib/console/client-utils.ts"
import type { SiteSettings } from "../../../lib/site/settings.ts"

const ACCENTS: Array<[string, string, string]> = [
	["berry", "Berry", "#c41a52"],
	["lavender", "Lavender", "#8b6fe0"],
	["mint", "Mint", "#2f9e76"],
	["peach", "Peach", "#e9783c"],
	["sky", "Sky", "#3b82e0"],
	["plum", "Plum", "#a83388"],
	["mono", "Graphite", "#34304f"],
]

const LANDING_SECTIONS: Array<[keyof SiteSettings["landing"], string, string]> = [
	["showRoutingDemo", "Routing demo", "The clothes rail with the hopping cat"],
	["showSteps", "Four steps", "Scope, reserve, route, settle"],
	["showProviders", "Providers band", "OpenAI, Anthropic, Gemini, OpenRouter"],
	["showOwnership", "Ownership cards", "Keys, spending, deployment"],
	["showSdkSamples", "SDK samples", "Code tabs for JavaScript, Python and cURL"],
	["showSetup", "Setup steps", "Three steps to a first request"],
	["showFaq", "FAQ", "Before you deploy"],
]

function Field(props: { id: string; label: string; hint?: string; children: ReactNode; wide?: boolean }) {
	return (
		<div className={"field" + (props.wide ? " field-wide" : "")}>
			<label htmlFor={props.id}>{props.label}</label>
			{props.children}
			{props.hint ? <span className="hint">{props.hint}</span> : null}
		</div>
	)
}

function Toggle(props: { id: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void; label: string; hint?: string }) {
	return (
		<label className="site-toggle" htmlFor={props.id}>
			<input
				id={props.id}
				type="checkbox"
				checked={props.checked}
				disabled={props.disabled}
				onChange={(event) => props.onChange(event.target.checked)}
			/>
			<span className="site-toggle-track" aria-hidden="true" />
			<span>
				<strong>{props.label}</strong>
				{props.hint ? <small>{props.hint}</small> : null}
			</span>
		</label>
	)
}

export default function SiteSettingsPage() {
	const session = useSession()
	const router = useRouter()
	const root = session?.role === "root"
	const resource = useApi<{ site: SiteSettings }>("/api/admin/site")
	const [form, setForm] = useState<SiteSettings | null>(null)
	/** What the server has, as far as this page knows. */
	const [base, setBase] = useState<SiteSettings | null>(null)
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const pending = useRef(false)
	const notify = useToast()
	const confirm = useConfirm()

	useEffect(() => {
		const site = resource.data?.site
		if (!site) return
		setForm((current) => (current && base ? keepEdits(current, base, site) : site))
		setBase(site)
		// Runs for new data only; `base` is what the edits were made on.
	}, [resource.data])

	function update<S extends keyof SiteSettings, K extends keyof SiteSettings[S]>(section: S, key: K, value: SiteSettings[S][K]) {
		setForm((current) => (current ? { ...current, [section]: { ...current[section], [key]: value } } : current))
	}

	const dirty = Boolean(form && base && Object.keys(changedFields(form, base)).length)

	useEffect(() => {
		if (!dirty) return
		// Closing the tab or reloading asks first while something is not saved.
		const ask = (event: BeforeUnloadEvent) => event.preventDefault()
		window.addEventListener("beforeunload", ask)
		return () => window.removeEventListener("beforeunload", ask)
	}, [dirty])

	async function save(event?: FormEvent) {
		event?.preventDefault()
		if (!form || !base || pending.current) return
		if (form.maintenance.enabled && !base.maintenance.enabled) {
			const ok = await confirm({
				title: "Turn on maintenance mode?",
				description: "Every ordinary user's API requests will get a 503 with your message until you turn it off. Admin and root keys keep working.",
				action: "Turn on maintenance",
				danger: true,
			})
			if (!ok) return
		}
		pending.current = true
		setBusy(true)
		setError("")
		try {
			// Only what was changed here: the rest may be newer on the server.
			const { site } = await api.patch<{ site: SiteSettings }>("/api/admin/site", changedFields(form, base))
			setForm((current) => (current ? keepEdits(current, form, site) : site))
			setBase(site)
			// The name in the sidebar and the banner come from the page's frame.
			router.refresh()
			notify("Site settings saved. Pages pick them up within a few seconds.")
		} catch (cause) {
			setError(messageOf(cause))
		} finally {
			pending.current = false
			setBusy(false)
		}
	}

	return (
		<>
			<PageHeader
				eyebrow="system"
				title="Site settings"
				description={root ? "Branding, the announcement banner, sign-up, maintenance mode and what new visitors see first." : "Branding, the announcement banner and what new visitors see first. Sign-up and maintenance mode are up to root."}
				actions={
					<>
						<RefreshButton onClick={resource.reload} loading={resource.loading} />
						<Link className="btn" href="/" target="_blank">
							<Eye size={16} />
							View site
						</Link>
					</>
				}
			/>
			<ErrorNote message={error || resource.error} />
			{!form ? (
				resource.loading ? <Loading rows={6} /> : null
			) : (
				<form className="site-form" onSubmit={save}>
					<section className="section" style={{ position: "relative" }}>
						<Cat className="cat-on-settings" pose="sit" color="calico" />
						<Panel title="Branding" note="Landing page, tab titles and wordmarks">
							<div className="form-grid">
								<Field id="siteName" label="Site name" hint="The last word is tinted in the logo, like femboy api.">
									<input id="siteName" value={form.branding.siteName} maxLength={60} required
										onChange={(event) => update("branding", "siteName", event.target.value)} />
								</Field>
								<Field id="tagline" label="Tagline" hint="The handwritten line above the headline.">
									<input id="tagline" value={form.branding.tagline} maxLength={120}
										onChange={(event) => update("branding", "tagline", event.target.value)} />
								</Field>
								<Field id="heroLine1" label="Headline, first line">
									<input id="heroLine1" value={form.branding.heroLine1} maxLength={60} required
										onChange={(event) => update("branding", "heroLine1", event.target.value)} />
								</Field>
								<Field id="heroLine2" label="Headline, second line">
									<input id="heroLine2" value={form.branding.heroLine2} maxLength={60}
										onChange={(event) => update("branding", "heroLine2", event.target.value)} />
								</Field>
								<Field id="heroDescription" label="Introduction" wide>
									<textarea id="heroDescription" rows={3} value={form.branding.heroDescription} maxLength={400}
										onChange={(event) => update("branding", "heroDescription", event.target.value)} />
								</Field>
								<Field id="footerNote" label="Footer note" wide>
									<input id="footerNote" value={form.branding.footerNote} maxLength={240}
										onChange={(event) => update("branding", "footerNote", event.target.value)} />
								</Field>
								<Field id="repositoryUrl" label="Source code link" hint="https:// only.">
									<input id="repositoryUrl" type="url" value={form.branding.repositoryUrl} maxLength={500}
										onChange={(event) => update("branding", "repositoryUrl", event.target.value)} />
								</Field>
								<Field id="supportUrl" label="Support link" hint="Optional. https:// or a path like /setup.">
									<input id="supportUrl" value={form.branding.supportUrl} maxLength={500} placeholder="https://discord.gg/…"
										onChange={(event) => update("branding", "supportUrl", event.target.value)} />
								</Field>
							</div>
						</Panel>
					</section>

					<section className="section">
						<Panel title="Announcement" note="A banner across the top of every page">
							<div className="form-grid">
								<div className="field field-wide">
									<Toggle id="announcement-enabled" checked={form.announcement.enabled}
										onChange={(value) => update("announcement", "enabled", value)}
										label="Show the announcement" hint="Visitors can dismiss it if you allow that below." />
								</div>
								<Field id="announcement-text" label="Message" wide>
									<input id="announcement-text" value={form.announcement.text} maxLength={280}
										placeholder="New: sign in with Discord and Google!"
										onChange={(event) => update("announcement", "text", event.target.value)} />
								</Field>
								<Field id="announcement-tone" label="Style">
									<select id="announcement-tone" value={form.announcement.tone}
										onChange={(event) => update("announcement", "tone", event.target.value as SiteSettings["announcement"]["tone"])}>
										<option value="info">Info</option>
										<option value="success">Celebration</option>
										<option value="warn">Warning</option>
									</select>
								</Field>
								<div className="field">
									<Toggle id="announcement-dismissible" checked={form.announcement.dismissible}
										onChange={(value) => update("announcement", "dismissible", value)}
										label="Can be dismissed" />
								</div>
								<Field id="announcement-link" label="Link" hint="Optional. https:// or a path.">
									<input id="announcement-link" value={form.announcement.linkUrl} maxLength={500}
										onChange={(event) => update("announcement", "linkUrl", event.target.value)} />
								</Field>
								<Field id="announcement-label" label="Link text">
									<input id="announcement-label" value={form.announcement.linkLabel} maxLength={40} placeholder="Learn more"
										onChange={(event) => update("announcement", "linkLabel", event.target.value)} />
								</Field>
							</div>
							{form.announcement.enabled && form.announcement.text ? (
								<div className="site-preview">
									<span className="hint">Preview</span>
									<div className="announcement" data-tone={form.announcement.tone}>
										<Megaphone size={17} aria-hidden="true" />
										<p>{form.announcement.text} {form.announcement.linkUrl ? <u>{form.announcement.linkLabel || "Learn more"}</u> : null}</p>
									</div>
								</div>
							) : null}
						</Panel>
					</section>

					{/* Only root can save these, so nobody else is shown a form for them. */}
					{root ? (
					<div className="split section">
						<Panel title="Sign-up and sign-in" note="Root only">
							<div className="form-grid form-grid-single">
								<Field id="registration" label="Who can create an account" hint="Applies to the password form and to new OAuth sign-ins.">
									<select id="registration" value={form.access.registration}
										onChange={(event) => update("access", "registration", event.target.value as SiteSettings["access"]["registration"])}>
										<option value="env">Follow REGISTRATION_ENABLED</option>
										<option value="open">Anyone</option>
										<option value="closed">Nobody (invite only)</option>
									</select>
								</Field>
								<AmountField label="Starting balance for new accounts" per={session?.quotaPerUnit || 500_000}
									units={form.access.newUserQuota}
									onChange={(units) => update("access", "newUserQuota", units ?? 0)}
									hint="Zero means new people need a credit code or a top-up before their first request." />
								<Toggle id="selfServiceKeys" checked={form.access.selfServiceKeys}
									onChange={(value) => update("access", "selfServiceKeys", value)}
									label="People can create their own keys"
									hint="From My account, up to 20 each, limited by their balance. Leave off if you hand out keys restricted to certain models." />
								<Field id="newUserGroup" label="Group for new accounts" hint="Letters, digits, - and _.">
									<input id="newUserGroup" value={form.access.newUserGroup} maxLength={64} pattern="[A-Za-z0-9_\-]+"
										onChange={(event) => update("access", "newUserGroup", event.target.value)} />
								</Field>
								<Field id="loginNotice" label="Note on the sign-in page">
									<input id="loginNotice" value={form.access.loginNotice} maxLength={280}
										placeholder="Accounts are approved within a day."
										onChange={(event) => update("access", "loginNotice", event.target.value)} />
								</Field>
								<Toggle id="hidePasswordLogin" checked={form.access.hidePasswordLogin}
									onChange={(value) => update("access", "hidePasswordLogin", value)}
									label="Only show OAuth buttons"
									hint="Hides the password form when at least one provider is set up. Operators still reach it at /login?password=1." />
							</div>
						</Panel>
						<Panel title="Maintenance mode" note="Root only">
							<div className="form-grid form-grid-single">
								<Toggle id="maintenance" checked={form.maintenance.enabled}
									onChange={(value) => update("maintenance", "enabled", value)}
									label="Pause the API for ordinary users"
									hint="Their requests get a 503 with your message. Admin and root keys keep working, so you can test." />
								<Field id="maintenanceMessage" label="Message">
									<textarea id="maintenanceMessage" rows={3} value={form.maintenance.message} maxLength={280}
										onChange={(event) => update("maintenance", "message", event.target.value)} />
								</Field>
								{form.maintenance.enabled ? (
									<p className="privacy-note">
										<Wrench size={16} />
										Maintenance is on. Remember to switch it off.
									</p>
								) : null}
							</div>
						</Panel>
					</div>
					) : null}

					<div className="split section">
						<Panel title="Defaults for new visitors" note="Until they choose their own">
							<div className="form-grid form-grid-single">
								<Field id="defaultTheme" label="Theme">
									<select id="defaultTheme" value={form.defaults.theme}
										onChange={(event) => update("defaults", "theme", event.target.value as SiteSettings["defaults"]["theme"])}>
										<option value="system">Follow the device</option>
										<option value="light">Light</option>
										<option value="dark">Dark</option>
									</select>
								</Field>
								<div className="field">
									<span className="field-label">Accent colour</span>
									<div className="pref-choices">
										{ACCENTS.map(([value, label, swatch]) => (
											<button key={value} type="button" className="pref-choice"
												aria-pressed={form.defaults.accent === value}
												onClick={() => update("defaults", "accent", value as SiteSettings["defaults"]["accent"])}>
												<span className="pref-swatch" style={{ background: swatch }} />
												{label}
											</button>
										))}
									</div>
								</div>
								<Field id="defaultCats" label="Cats">
									<select id="defaultCats" value={form.defaults.cats}
										onChange={(event) => update("defaults", "cats", event.target.value as SiteSettings["defaults"]["cats"])}>
										<option value="lively">Lively (hopping around)</option>
										<option value="calm">Calm (sitting still)</option>
										<option value="off">No cats</option>
									</select>
								</Field>
							</div>
						</Panel>
						<Panel title="Landing page sections" note="Hero and closing always show">
							<div className="site-toggles">
								{LANDING_SECTIONS.map(([key, label, hint]) => (
									<Toggle key={key} id={`landing-${key}`} checked={form.landing[key]}
										onChange={(value) => update("landing", key, value)} label={label} hint={hint} />
								))}
							</div>
						</Panel>
					</div>

					<div className="site-savebar" data-dirty={dirty}>
						<span>
							<Sparkles size={16} />
							You have unsaved changes.
						</span>
						<div>
							<button className="btn" type="button" disabled={!dirty || busy}
								onClick={() => setForm(base)}>
								<RotateCcw size={16} />
								Discard
							</button>
							<button className="btn btn-primary" type="submit" disabled={!dirty || busy}>
								<Save size={16} />
								{busy ? "Saving…" : "Save site settings"}
							</button>
						</div>
					</div>
				</form>
			)}
			<Callout tone="ok">
				<UserPlus size={16} style={{ verticalAlign: "-3px", marginRight: 6 }} />
				Sign-in providers (Google, Discord, …) are switched on with environment variables in Vercel; see
				Settings → Sign-in methods for the exact names and callback URLs.
			</Callout>
		</>
	)
}
