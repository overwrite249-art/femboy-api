"use client"
import { useMemo, useState } from "react"
import type { FormEvent } from "react"
import { ArrowRight, Pencil, Plus, Trash2 } from "lucide-react"
import { Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { matchesSearch } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import { DataTable, Empty, ErrorNote, Loading, PageHeader, Panel, Pill, RefreshButton, SearchInput, Segmented, formatUsd, useApi } from "../ui.tsx"

type Price = { _id: string; modelRatio: number; completionRatio: number; cachedRatio?: number; perCallQuota?: number }
type Card = { model: string; in: number; out: number }
type Pricing = { pricing: Price[]; builtin: Card[]; models: string[]; quotaPerUnit: number }
type Mapping = { _id: string; from: string; to: string; channelId?: string }
type Group = { _id: string; ratio: number }
type Row = { model: string; in: number; out: number; cached?: number; perCall?: number; source: "yours" | "built in" | "fallback" }
type Form = { model: string; in: string; out: string; cached: string; perCall: string; existing: boolean }

/** What an unlisted model costs; mirrors FALLBACK_CARD in lib/pricing. */
const FALLBACK = { in: 2.5, out: 10 }
const usd = (value: number) => "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const trim = (value: number) => String(Number(value.toPrecision(10)))
const plain = (model: string) => model.toLowerCase().trim().replace(/^[^/]*\//, "")

export default function PricingPage() {
	const prices = useApi<Pricing>("/api/admin/pricing")
	const mappings = useApi<{ mappings: Mapping[] }>("/api/admin/mappings")
	const groups = useApi<{ groupRatios: Group[] }>("/api/admin/group-ratios")
	const confirm = useConfirm()
	const notify = useToast()
	const [query, setQuery] = useState("")
	const [show, setShow] = useState<"served" | "yours" | "all">("served")
	const [form, setForm] = useState<Form | null>(null)
	const [formError, setFormError] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [alias, setAlias] = useState({ from: "", to: "" })
	const [group, setGroup] = useState({ name: "", percent: "" })
	const [sample, setSample] = useState({ model: "", input: "1000", output: "500", group: "" })

	const per = prices.data?.quotaPerUnit ?? 500_000
	const rows = useMemo<Row[]>(() => {
		if (!prices.data) return []
		const toUsd = (ratio: number) => (ratio * 1_000_000) / per
		const own = new Map(prices.data.pricing.map((price) => [price._id, price]))
		const cards = [...prices.data.builtin].sort((left, right) => right.model.length - left.model.length)
		const names = new Set([...own.keys(), ...prices.data.builtin.map((card) => card.model), ...prices.data.models.map(plain)])
		return [...names].map((model) => {
			const price = own.get(model)
			if (price) return { model, in: toUsd(price.modelRatio), out: toUsd(price.modelRatio * price.completionRatio), cached: price.cachedRatio === undefined ? undefined : toUsd(price.modelRatio * price.cachedRatio), perCall: price.perCallQuota ? price.perCallQuota / per : undefined, source: "yours" as const }
			const card = cards.find((entry) => model === entry.model) ?? cards.find((entry) => model.startsWith(entry.model))
			return card ? { model, in: card.in, out: card.out, source: "built in" as const } : { model, ...FALLBACK, source: "fallback" as const }
		}).sort((left, right) => left.model.localeCompare(right.model))
	}, [prices.data, per])
	const served = new Set((prices.data?.models ?? []).map(plain))
	const shown = rows.filter((row) => matchesSearch(query, row.model) && (show === "all" || (show === "yours" ? row.source === "yours" : served.has(row.model) || row.source === "yours")))
	const guessed = rows.filter((row) => row.source === "fallback" && served.has(row.model))

	async function run(action: () => Promise<unknown>, reload: () => void, done: string, onError = setError) {
		if (busy) return
		setBusy(true)
		onError("")
		try {
			await action()
			reload()
			notify(done)
		} catch (cause) {
			onError(messageOf(cause))
		} finally {
			setBusy(false)
		}
	}
	function edit(row?: Row) {
		setFormError("")
		setForm(row ? { model: row.model, in: trim(row.in), out: trim(row.out), cached: row.cached === undefined ? "" : trim(row.cached), perCall: row.perCall === undefined ? "" : trim(row.perCall), existing: row.source === "yours" } : { model: "", in: "", out: "", cached: "", perCall: "", existing: false })
	}
	function save(event: FormEvent) {
		event.preventDefault()
		if (!form) return
		void run(async () => {
			const input = Number(form.in), output = Number(form.out)
			// Output is stored as a multiple of input, so a free input with a paid
			// output cannot be expressed; say so instead of billing it as free.
			if (input === 0 && output > 0) throw new Error("Input needs a price above zero when output has one. Use a very small amount such as 0.0001.")
			await api.post("/api/admin/pricing", {
				model: form.model,
				modelRatio: (input * per) / 1_000_000,
				completionRatio: input ? output / input : 0,
				cachedRatio: form.cached === "" || !input ? null : Number(form.cached) / input,
				perCallQuota: form.perCall === "" ? null : Math.round(Number(form.perCall) * per),
			})
			setForm(null)
		}, prices.reload, `${form.model} now costs ${usd(Number(form.in))} in and ${usd(Number(form.out))} out per million tokens.`, setFormError)
	}
	async function reset(model: string) {
		if (!(await confirm({ title: `Drop your price for ${model}?`, description: "The next request uses the built-in price, or the fallback if there is none.", action: "Drop price" }))) return
		void run(async () => {
			await api.remove("/api/admin/pricing/" + encodeURIComponent(model))
			setForm(null)
		}, prices.reload, "Price dropped.")
	}

	const card = rows.find((row) => row.model === plain(sample.model))
	const ratio = groups.data?.groupRatios.find((row) => row._id === (sample.group || "default"))?.ratio ?? 1
	// The flat fee is charged in full, whatever the group (docs/COST.md).
	const estimate = card ? ((Number(sample.input) * card.in + Number(sample.output) * card.out) / 1_000_000) * ratio + (card.perCall ?? 0) : null

	return (
		<>
			<PageHeader
				eyebrow="manage"
				title="Pricing"
				description="What a request takes from someone's balance, in dollars per million tokens."
				actions={
					<>
						<RefreshButton onClick={() => { prices.reload(); mappings.reload(); groups.reload() }} loading={prices.loading || mappings.loading || groups.loading} />
						<button className="btn btn-primary" type="button" onClick={() => edit()}><Plus size={16} />Set a price</button>
					</>
				}
			/>
			<ErrorNote message={error || prices.error || mappings.error || groups.error} />
			<section className="section">
				<Panel>
					<div className="toolbar">
						<SearchInput value={query} onChange={setQuery} placeholder="Model name…" />
						<Segmented label="Which prices" value={show} onChange={setShow} options={[["served", "In use"], ["yours", "Set by you"], ["all", "All"]]} />
					</div>
					{guessed.length && show !== "yours" && !query ? (
						<p className="toolbar-note">{guessed.length === 1 ? "One model you serve has" : `${guessed.length} models you serve have`} no known price and {guessed.length === 1 ? "is" : "are"} billed at the fallback, {usd(FALLBACK.in)} in and {usd(FALLBACK.out)} out.</p>
					) : null}
					{!prices.data ? (prices.loading ? <Loading rows={6} /> : null) : shown.length ? (
						<DataTable
							label="Model prices"
							rows={shown}
							rowKey={(row) => row.model}
							openLabel={(row) => row.model}
							onOpen={edit}
							columns={[
								{ key: "model", label: "Model", render: (row) => <code>{row.model}</code> },
								{ key: "in", label: "Input / 1M", num: true, render: (row) => usd(row.in) },
								{ key: "out", label: "Output / 1M", num: true, render: (row) => usd(row.out) },
								{ key: "cached", label: "Cached / 1M", num: true, render: (row) => (row.cached === undefined ? <span className="hint">default</span> : usd(row.cached)) },
								{ key: "source", label: "Price is", render: (row) => <Pill tone={row.source === "yours" ? "info" : row.source === "fallback" ? "warn" : "idle"}>{row.source === "yours" ? "set by you" : row.source}</Pill> },
								{ key: "edit", label: "", plain: true, num: true, render: (row) => <div className="row-actions"><button type="button" className="icon-btn" title="Edit" aria-label={`Edit ${row.model}`} onClick={() => edit(row)}><Pencil size={16} /></button></div> },
							]}
						/>
					) : (
						<Empty spot={query ? "box" : "jar"} cat="lavender">
							<h3>{query ? "No such model" : "Nothing here yet"}</h3>
							<p>{query ? "Set a price for it, or check the spelling." : show === "yours" ? "You have not set any price. Built-in prices apply." : "List models on a channel and they appear here."}</p>
						</Empty>
					)}
				</Panel>
			</section>
			<div className="split section">
				<Panel title="What would it cost?">
					<div className="form">
						<div className="field field-wide">
							<label htmlFor="calc-model">Model</label>
							<input id="calc-model" list="calc-models" value={sample.model} placeholder="gpt-5-mini" onChange={(event) => setSample({ ...sample, model: event.target.value })} />
							<datalist id="calc-models">{rows.map((row) => <option key={row.model} value={row.model} />)}</datalist>
						</div>
						<div className="field"><label htmlFor="calc-in">Input tokens</label><input id="calc-in" type="number" min={0} value={sample.input} onChange={(event) => setSample({ ...sample, input: event.target.value })} /></div>
						<div className="field"><label htmlFor="calc-out">Output tokens</label><input id="calc-out" type="number" min={0} value={sample.output} onChange={(event) => setSample({ ...sample, output: event.target.value })} /></div>
						<div className="field field-wide">
							<label htmlFor="calc-group">For someone in group</label>
							<select id="calc-group" value={sample.group} onChange={(event) => setSample({ ...sample, group: event.target.value })}><option value="">default</option>{(groups.data?.groupRatios ?? []).filter((row) => row._id !== "default").map((row) => <option key={row._id}>{row._id}</option>)}</select>
						</div>
					</div>
					<p className="calc-result" aria-live="polite">
						{estimate === null ? <span className="hint">Pick a model to see the price of one request.</span> : <><strong>{estimate < 0.01 ? "$" + estimate.toFixed(6) : formatUsd(estimate)}</strong> per request, <strong>{formatUsd(estimate * 1000)}</strong> per thousand</>}
					</p>
				</Panel>
				<Panel title="Group discounts">
					<ul className="mini-list">
						{(groups.data?.groupRatios ?? []).map((row) => (
							<li key={row._id}>
								<span><code>{row._id}</code><small>{row.ratio === 1 ? "full price" : row.ratio < 1 ? `${Number(((1 - row.ratio) * 100).toFixed(2))}% off` : `${Number(((row.ratio - 1) * 100).toFixed(2))}% extra`}</small></span>
								<strong>{Number((row.ratio * 100).toFixed(2))}%</strong>
								<button type="button" className="icon-btn icon-danger" aria-label={`Remove ${row._id}`} disabled={busy} onClick={() => run(() => api.remove("/api/admin/group-ratios/" + encodeURIComponent(row._id)), groups.reload, `${row._id} pays full price again.`)}><Trash2 size={16} /></button>
							</li>
						))}
						{groups.data && !groups.data.groupRatios.length ? <li className="hint">Everyone pays full price.</li> : null}
					</ul>
					<form className="inline-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { await api.post("/api/admin/group-ratios", { group: group.name, ratio: Number(group.percent) / 100 }); setGroup({ name: "", percent: "" }) }, groups.reload, `${group.name} pays ${group.percent}% of the price.`) }}>
						<div className="field"><label htmlFor="group-name">Group</label><input id="group-name" required maxLength={64} placeholder="friends" value={group.name} onChange={(event) => setGroup({ ...group, name: event.target.value })} /></div>
						<div className="field"><label htmlFor="group-percent">Pays, in %</label><input id="group-percent" type="number" min={0} step="any" required placeholder="50" value={group.percent} onChange={(event) => setGroup({ ...group, percent: event.target.value })} /></div>
						<button className="btn" type="submit" disabled={busy}>Save</button>
					</form>
				</Panel>
			</div>
			<section className="section">
				<Panel title="Model aliases" note="Ask for one name, get another">
					<ul className="mini-list">
						{(mappings.data?.mappings ?? []).map((row) => (
							<li key={row._id}>
								<span className="alias"><code>{row.from}</code><ArrowRight size={15} aria-label="is sent as" /><code>{row.to}</code>{row.channelId ? <small>one channel only</small> : null}</span>
								<button type="button" className="icon-btn icon-danger" aria-label={`Remove alias ${row.from}`} disabled={busy} onClick={() => run(() => api.remove("/api/admin/mappings/" + encodeURIComponent(row._id)), mappings.reload, "Alias removed.")}><Trash2 size={16} /></button>
							</li>
						))}
						{mappings.data && !mappings.data.mappings.length ? <li className="hint">No aliases. Models are sent under the name apps ask for.</li> : null}
					</ul>
					<form className="inline-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { await api.post("/api/admin/mappings", alias); setAlias({ from: "", to: "" }) }, mappings.reload, `${alias.from} is now sent as ${alias.to}.`) }}>
						<div className="field"><label htmlFor="alias-from">When an app asks for</label><input id="alias-from" required maxLength={200} placeholder="gpt-4" value={alias.from} onChange={(event) => setAlias({ ...alias, from: event.target.value })} /></div>
						<div className="field"><label htmlFor="alias-to">Send</label><input id="alias-to" list="calc-models" required maxLength={200} placeholder="gpt-4o" value={alias.to} onChange={(event) => setAlias({ ...alias, to: event.target.value })} /></div>
						<button className="btn" type="submit" disabled={busy}>Add alias</button>
					</form>
					<p className="hint">Billing uses the name that was asked for.</p>
				</Panel>
			</section>

			<Dialog open={Boolean(form)} title={form?.model && form.existing ? "Edit price" : "Set a price"} onClose={() => setForm(null)}>
				{form ? (
					<form onSubmit={save}>
						<div className="dialog-body">
							<ErrorNote message={formError} />
							<div className="field">
								<label htmlFor="price-model">Model</label>
								<input id="price-model" data-autofocus={!form.model || undefined} list="calc-models" required maxLength={200} readOnly={form.existing} value={form.model} placeholder="gpt-5-mini" onChange={(event) => setForm({ ...form, model: event.target.value })} />
							</div>
							<div className="form">
								<div className="field"><label htmlFor="price-in">Input, $ per million</label><input id="price-in" type="number" min={0} step="any" required value={form.in} onChange={(event) => setForm({ ...form, in: event.target.value })} /></div>
								<div className="field"><label htmlFor="price-out">Output, $ per million</label><input id="price-out" type="number" min={0} step="any" required value={form.out} onChange={(event) => setForm({ ...form, out: event.target.value })} /></div>
								<div className="field"><label htmlFor="price-cached">Cached input, $ per million</label><input id="price-cached" type="number" min={0} step="any" placeholder="Provider default" value={form.cached} onChange={(event) => setForm({ ...form, cached: event.target.value })} /></div>
								<div className="field"><label htmlFor="price-call">Flat fee per call, $</label><input id="price-call" type="number" min={0} step="any" placeholder="None" value={form.perCall} onChange={(event) => setForm({ ...form, perCall: event.target.value })} /></div>
							</div>
							<p className="hint">Applies to the next request. Anything with a price costs at least one quota unit.</p>
						</div>
						<div className="dialog-actions">
							{form.existing ? <button type="button" className="btn btn-danger push-left" disabled={busy} onClick={() => reset(form.model)}>Use built-in price</button> : null}
							<button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>Save price</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}
