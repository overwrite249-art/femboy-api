"use client"
import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import { ArrowDown, ArrowUp, FlaskConical, KeyRound, Pencil, Plus, ShieldCheck, Trash2 } from "lucide-react"
import { Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { matchesSearch, moveByOne } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import {
	Callout,
	Chips,
	DataTable,
	Empty,
	ErrorNote,
	Loading,
	Money,
	PageHeader,
	Panel,
	Pill,
	RefreshButton,
	SearchInput,
	Segmented,
	Switch,
	formatNumber,
	formatPercent,
	splitList,
	useApi,
	useParam,
} from "../ui.tsx"

type Channel = {
	_id: string
	name: string
	type: string
	baseUrl: string
	status: string
	priority: number
	weight: number
	groups?: string[]
	models?: string[]
	modelMapping?: Record<string, string>
	testModel?: string
	keyCount: number
	autoDisabled?: boolean
	failCount?: number
	month: { requests: number; errors: number; quota: number }
}
type Probe = { channelId: string; name: string; ok: boolean; model?: string; elapsedMs?: number; detail?: string }

const CHAT = ["openai", "anthropic", "gemini", "openrouter", "azure", "vertex", "deepseek", "xai", "mistral", "groq", "cohere", "moonshot", "qwen", "zhipu", "baidu", "ollama"]
const MEDIA = ["midjourney", "suno", "kling", "jimeng", "vidu", "dify", "video"]
const PRESETS: Record<string, { url: string; models: string }> = {
	openai: { url: "https://api.openai.com", models: "" },
	anthropic: { url: "https://api.anthropic.com", models: "" },
	gemini: { url: "https://generativelanguage.googleapis.com", models: "" },
	openrouter: { url: "https://openrouter.ai/api", models: "" },
	deepseek: { url: "https://api.deepseek.com", models: "deepseek-chat, deepseek-reasoner" },
	groq: { url: "https://api.groq.com/openai", models: "" },
	mistral: { url: "https://api.mistral.ai", models: "" },
	xai: { url: "https://api.x.ai", models: "" },
}

type Form = { id: string; name: string; type: string; baseUrl: string; models: string; groups: string; priority: string; weight: string; keys: string; mapping: string; testModel: string }
const BLANK: Form = { id: "", name: "", type: "openai", baseUrl: PRESETS.openai.url, models: "", groups: "default", priority: "100", weight: "10", keys: "", mapping: "", testModel: "" }

function toForm(channel: Channel): Form {
	return {
		id: channel._id,
		name: channel.name,
		type: channel.type,
		baseUrl: channel.baseUrl,
		models: (channel.models ?? []).join("\n"),
		groups: (channel.groups ?? []).join(", "),
		priority: String(channel.priority),
		weight: String(channel.weight),
		keys: "",
		mapping: Object.entries(channel.modelMapping ?? {}).map(([from, to]) => `${from} = ${to}`).join("\n"),
		testModel: channel.testModel ?? "",
	}
}

/** "asked = sent" lines. Throws on a line that is not a pair. */
function parseMapping(text: string): Record<string, string> {
	const out: Record<string, string> = {}
	for (const line of text.split("\n").map((part) => part.trim()).filter(Boolean)) {
		const [from, to, extra] = line.split("=").map((part) => part.trim())
		if (!from || !to || extra !== undefined) throw new Error(`"${line}" should look like: requested-name = provider-name`)
		out[from] = to
	}
	return out
}

export default function ChannelsPage() {
	const list = useApi<{ channels: Channel[]; total: number; quotaPerUnit: number }>("/api/admin/channels?limit=200")
	const confirm = useConfirm()
	const notify = useToast()
	const [query, setQuery] = useParam("q")
	const [state, setState] = useState<"all" | "on" | "off">("all")
	const [form, setForm] = useState<Form | null>(null)
	const [formError, setFormError] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [testing, setTesting] = useState<Set<string>>(new Set())
	const [probes, setProbes] = useState<Record<string, Probe>>({})

	useEffect(() => {
		const open = () => {
			if (window.location.hash !== "#create") return
			setForm(BLANK)
			setFormError("")
			history.replaceState(null, "", window.location.pathname + window.location.search)
		}
		open()
		window.addEventListener("hashchange", open)
		return () => window.removeEventListener("hashchange", open)
	}, [])

	const all = list.data?.channels ?? []
	const isOn = (channel: Channel) => channel.status === "enabled" && !channel.autoDisabled
	const shown = all.filter((channel) =>
		matchesSearch(query, channel.name, channel.type, channel.models, channel.baseUrl) &&
		(state === "all" || isOn(channel) === (state === "on")),
	)

	async function run(action: () => Promise<unknown>, done: string, onError = setError) {
		if (busy) return
		setBusy(true)
		onError("")
		try {
			await action()
			if (done) notify(done)
		} catch (cause) {
			onError(messageOf(cause))
		} finally {
			// After a failure as well: several requests may have gone through before it.
			list.reload()
			setBusy(false)
		}
	}
	function save(event: FormEvent) {
		event.preventDefault()
		if (!form) return
		void run(async () => {
			const keys = form.keys.split("\n").map((key) => key.trim()).filter(Boolean)
			const body = {
				name: form.name,
				type: form.type,
				baseUrl: form.baseUrl,
				models: splitList(form.models),
				groups: splitList(form.groups),
				priority: Number(form.priority),
				weight: Number(form.weight),
				modelMapping: parseMapping(form.mapping),
				testModel: form.testModel,
			}
			if (form.id) {
				await api.patch("/api/admin/channels/" + form.id, body)
				// Blank means "keep what is there": sealed keys cannot be shown.
				if (keys.length) await api.post(`/api/admin/channels/${form.id}/keys`, { keys })
			} else await api.post("/api/admin/channels", { ...body, keys })
			setForm(null)
		}, form.id ? "Channel saved." : "Channel connected.", setFormError)
	}
	async function toggle(channel: Channel, on: boolean) {
		if (!on && !all.some((other) => other._id !== channel._id && isOn(other))) {
			if (!(await confirm({ title: `Turn off ${channel.name}?`, description: "It is the only channel that is on, so every model request will fail until you turn one back on.", action: "Turn off", danger: true }))) return
		}
		void run(() => api.patch("/api/admin/channels/" + channel._id, { status: on ? "enabled" : "disabled", ...(on ? {} : { autoDisabled: false }) }), `${channel.name} is ${on ? "on" : "off"}.`)
	}
	async function remove(channel: Channel) {
		if (!(await confirm({ title: `Delete ${channel.name}?`, description: "The channel and its sealed provider keys are removed for good. Past usage stays in the log.", action: "Delete channel", danger: true }))) return
		void run(async () => {
			await api.remove("/api/admin/channels/" + channel._id)
			setForm(null)
		}, `${channel.name} deleted.`)
	}
	function move(channel: Channel, by: -1 | 1) {
		void run(async () => {
			for (const { _id, priority } of moveByOne(all, all.indexOf(channel), by)) await api.patch("/api/admin/channels/" + _id, { priority })
		}, "")
	}
	async function test(targets: Channel[]) {
		if (targets.length > 1 && !(await confirm({ title: `Test ${targets.length} channels?`, description: "Each gets one real request for a single token, which your providers may bill.", action: "Run tests" }))) return
		setError("")
		// A failed test can switch a channel off, so the list is read again after.
		void Promise.all(targets.map((channel) => {
			setTesting((current) => new Set(current).add(channel._id))
			return api.post<{ result: Probe }>(`/api/admin/channels/${channel._id}/test`)
				.then(({ result }) => {
					setProbes((current) => ({ ...current, [channel._id]: result }))
					if (targets.length === 1) notify(result.ok ? `${channel.name} answered${result.elapsedMs ? ` in ${formatNumber(result.elapsedMs)} ms` : ""}.` : `${channel.name} failed: ${result.detail ?? "no answer"}`, result.ok ? "ok" : "bad")
				})
				.catch((cause) => setProbes((current) => ({ ...current, [channel._id]: { channelId: channel._id, name: channel.name, ok: false, detail: messageOf(cause) } })))
				.finally(() => setTesting((current) => {
					const next = new Set(current)
					next.delete(channel._id)
					return next
				}))
		})).then(list.reload)
	}
	/** A new channel's address and models follow the provider until somebody types their own. */
	const pickType = (type: string) => {
		if (!form) return
		const was = PRESETS[form.type], now = PRESETS[type]
		set({
			type,
			...(!form.id && form.baseUrl === (was?.url ?? "") ? { baseUrl: now?.url ?? "" } : {}),
			...(!form.id && form.models === (was?.models ?? "") ? { models: now?.models ?? "" } : {}),
		})
	}
	const set = (patch: Partial<Form>) => setForm((current) => (current ? { ...current, ...patch } : current))
	const editing = form?.id ? all.find((channel) => channel._id === form.id) : undefined

	return (
		<>
			<PageHeader
				eyebrow="manage"
				title="Channels"
				description="Each channel is one provider account. Requests go to the highest one that is on and has the model; ties are shared by weight."
				actions={
					<>
						<RefreshButton onClick={list.reload} loading={list.loading} />
						<button className="btn btn-primary" type="button" onClick={() => { setForm(BLANK); setFormError("") }}>
							<Plus size={16} />
							Add channel
						</button>
					</>
				}
			/>
			<ErrorNote message={error || list.error} />
			<Panel>
				<div className="toolbar">
					<SearchInput value={query} onChange={setQuery} placeholder="Name, provider or model…" />
					<Segmented label="Filter by state" value={state} onChange={setState} options={[["all", "All"], ["on", "On"], ["off", "Off"]]} />
					<button className="btn" type="button" disabled={!all.some(isOn) || testing.size > 0} onClick={() => test(all.filter(isOn))}>
						<FlaskConical size={16} />
						Test all
					</button>
				</div>
				{!list.data ? (
					list.loading ? <Loading rows={5} /> : null
				) : shown.length ? (
					<DataTable
						label="Channels, highest priority first"
						rows={shown}
						rowKey={(channel) => channel._id}
						resting={(channel) => !isOn(channel)}
						openLabel={(channel) => channel.name}
						onOpen={(channel) => { setForm(toForm(channel)); setFormError("") }}
						columns={[
							{ key: "name", label: "Channel", render: (channel) => <><strong>{channel.name}</strong><span className="hint">{channel.type}</span></> },
							{ key: "on", label: "On", render: (channel) => (
								<div className="state-cell">
									<Switch bare checked={isOn(channel)} onChange={(on) => toggle(channel, on)} label={`${channel.name} is on`} />
									{channel.autoDisabled ? <Pill tone="bad">switched off after {formatNumber(channel.failCount || 1)} fails</Pill> : null}
								</div>
							) },
							{ key: "models", label: "Models", render: (channel) => <Chips items={channel.models ?? []} empty="Any model" /> },
							{ key: "order", label: "Priority", num: true, render: (channel) => (
								<span className="order-cell">
									<span>{formatNumber(channel.priority)}<span className="hint">weight {channel.weight}</span></span>
									{shown.length === all.length ? (
										// Not `disabled` at the ends or while saving: that drops the focus,
										// and a channel is often moved several places in a row.
										<span className="order-buttons">
											<button type="button" aria-label={`Move ${channel.name} up`} aria-disabled={all[0] === channel || undefined} onClick={() => { if (all[0] !== channel) move(channel, -1) }}><ArrowUp size={14} /></button>
											<button type="button" aria-label={`Move ${channel.name} down`} aria-disabled={all.at(-1) === channel || undefined} onClick={() => { if (all.at(-1) !== channel) move(channel, 1) }}><ArrowDown size={14} /></button>
										</span>
									) : null}
								</span>
							) },
							{ key: "month", label: "This month", num: true, render: (channel) => <><Money quota={channel.month.quota} per={list.data!.quotaPerUnit} /><span className="hint">{formatNumber(channel.month.requests)} requests{channel.month.errors ? `, ${formatPercent(channel.month.errors, channel.month.requests)} failed` : ""}</span></> },
							{ key: "test", label: "", plain: true, num: true, render: (channel) => {
								const probe = probes[channel._id]
								return (
									<div className="row-actions">
										{probe && !testing.has(channel._id) ? <Pill tone={probe.ok ? "ok" : "bad"}><span title={probe.detail}>{probe.ok ? (probe.elapsedMs ? `${formatNumber(probe.elapsedMs)} ms` : "skipped") : probe.detail?.startsWith("status") ? probe.detail.slice(7) : "failed"}</span></Pill> : null}
										<button className="btn btn-small" type="button" disabled={testing.has(channel._id)} onClick={() => test([channel])}>{testing.has(channel._id) ? "Testing…" : "Test"}</button>
										<button className="icon-btn" type="button" title="Edit" aria-label={`Edit ${channel.name}`} onClick={() => { setForm(toForm(channel)); setFormError("") }}><Pencil size={16} /></button>
									</div>
								)
							} },
						]}
					/>
				) : (
					<Empty spot={all.length ? "box" : "hanger"} cat={all.length ? "grey" : "ginger"}>
						<h3>{all.length ? "Nothing matches" : "No channels yet"}</h3>
						<p>{all.length ? "Try another search or show every state." : "Add your first provider account and list the models it serves."}</p>
						{all.length ? (
							<button className="btn btn-small" type="button" onClick={() => { setQuery(""); setState("all") }}>Clear filters</button>
						) : (
							<button className="btn btn-primary" type="button" onClick={() => { setForm(BLANK); setFormError("") }}><Plus size={16} />Connect a provider</button>
						)}
					</Empty>
				)}
			</Panel>

			<Dialog open={Boolean(form)} title={form?.id ? "Edit channel" : "Add channel"} className="sheet" onClose={() => setForm(null)}>
				{form ? (
					<form onSubmit={save} autoComplete="off">
						<div className="dialog-body">
							<ErrorNote message={formError} />
							{editing?.autoDisabled ? <Callout tone="warn">Switched off automatically after {formatNumber(editing.failCount || 1)} failures in a row. Fix the cause, test it, then turn it back on in the list.</Callout> : null}
							{!form.id ? (
								<div className="provider-presets" role="group" aria-label="Start from a provider">
									{Object.keys(PRESETS).map((type) => (
										<button key={type} type="button" className={"pref-choice"} aria-pressed={form.type === type} onClick={() => set({ type, baseUrl: PRESETS[type].url, models: form.models === (PRESETS[form.type]?.models ?? "") ? PRESETS[type].models : form.models, name: !form.name || /^[a-z]+-primary$/.test(form.name) ? type + "-primary" : form.name })}>{type}</button>
									))}
								</div>
							) : null}
							<div className="form">
								<div className="field">
									<label htmlFor="ch-name">Name</label>
									<input id="ch-name" data-autofocus={!form.id || undefined} value={form.name} required maxLength={120} placeholder="openai-primary" onChange={(event) => set({ name: event.target.value })} />
								</div>
								<div className="field">
									<label htmlFor="ch-type">Provider</label>
									<select id="ch-type" value={form.type} onChange={(event) => pickType(event.target.value)}>
										<optgroup label="Chat">{CHAT.map((value) => <option key={value}>{value}</option>)}</optgroup>
										<optgroup label="Images, music and video">{MEDIA.map((value) => <option key={value}>{value}</option>)}</optgroup>
									</select>
								</div>
								<div className="field field-wide">
									<label htmlFor="ch-url">Base URL</label>
									<input id="ch-url" type="url" value={form.baseUrl} required maxLength={500} onChange={(event) => set({ baseUrl: event.target.value })} />
								</div>
								<div className="field field-wide">
									<label htmlFor="ch-models">Models</label>
									<textarea id="ch-models" className="mono" rows={4} spellCheck={false} value={form.models} placeholder={"gpt-5\ngpt-5-mini"} onChange={(event) => set({ models: event.target.value })} />
									<span className="hint">One per line or separated by commas. Empty means any model. {splitList(form.models).length ? `${splitList(form.models).length} listed.` : ""}</span>
								</div>
								<div className="field field-wide">
									<label htmlFor="ch-keys"><KeyRound size={14} /> {form.id ? "Replace provider keys" : "Provider keys"}</label>
									<textarea id="ch-keys" className="mono" rows={form.id ? 2 : 3} spellCheck={false} autoComplete="off" required={!form.id} value={form.keys} placeholder={form.id ? "Leave empty to keep the current keys" : "One per line"} onChange={(event) => set({ keys: event.target.value })} />
									<span className="hint">{form.id ? `${editing?.keyCount ?? 0} in use now. Anything you enter replaces all of them.` : "Several keys take turns. They are encrypted and can never be shown again."}</span>
								</div>
								<div className="field">
									<label htmlFor="ch-priority">Priority</label>
									<input id="ch-priority" type="number" min={0} max={1000000} required value={form.priority} onChange={(event) => set({ priority: event.target.value })} />
									<span className="hint">Higher is tried first.</span>
								</div>
								<div className="field">
									<label htmlFor="ch-weight">Weight</label>
									<input id="ch-weight" type="number" min={0} max={1000000} required value={form.weight} onChange={(event) => set({ weight: event.target.value })} />
									<span className="hint">Share among equal priorities.</span>
								</div>
							</div>
							<details className="disclosure" open={Boolean(form.mapping || form.testModel || (form.groups && form.groups !== "default"))}>
								<summary>Groups, model names and testing</summary>
								<div className="form">
									<div className="field">
										<label htmlFor="ch-groups">User groups</label>
										<input id="ch-groups" value={form.groups} onChange={(event) => set({ groups: event.target.value })} />
										<span className="hint">Who may use it. Separate with commas.</span>
									</div>
									<div className="field">
										<label htmlFor="ch-test">Test with model</label>
										<input id="ch-test" value={form.testModel} maxLength={200} placeholder="First listed model" onChange={(event) => set({ testModel: event.target.value })} />
									</div>
									<div className="field field-wide">
										<label htmlFor="ch-map">Rename models for this provider</label>
										<textarea id="ch-map" className="mono" rows={2} spellCheck={false} value={form.mapping} placeholder="gpt-4o = openai/gpt-4o" onChange={(event) => set({ mapping: event.target.value })} />
										<span className="hint">One per line: what apps ask for = what the provider calls it.</span>
									</div>
								</div>
							</details>
							<p className="privacy-note"><ShieldCheck size={16} />Addresses on private networks are refused, redirects included.</p>
						</div>
						<div className="dialog-actions">
							{editing ? <button type="button" className="btn btn-danger push-left" disabled={busy} onClick={() => remove(editing)}><Trash2 size={16} />Delete</button> : null}
							<button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : form.id ? "Save" : "Connect"}</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}
