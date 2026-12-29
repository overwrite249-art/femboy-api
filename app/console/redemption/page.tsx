"use client"
import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import { Ban, Download, Gift, Plus } from "lucide-react"
import { CopyButton, Dialog, useConfirm, useToast } from "../../components/interface.tsx"
import { expiryFrom } from "../../../lib/console/client-utils.ts"
import { api, messageOf } from "../api.ts"
import { AmountField, Callout, DataTable, Empty, ErrorNote, Loading, Money, PageHeader, Pager, Panel, Pill, RefreshButton, Segmented, formatDate, formatUsd, quotaToUsd, statusTone, useApi, withQuery } from "../ui.tsx"

type Code = { _id: string; codePrefix?: string; quota: number; status: string; batchId?: string; usedBy?: string; usedByName?: string; usedAt?: string; createdAt?: string; expiresAt?: string }
type Batch = { batchId: string; codes: string[]; worth: number }
const SIZE = 50

function saveText(name: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }))
	const link = document.createElement("a")
	link.href = url
	link.download = name
	link.click()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function RedemptionPage() {
	const [status, setStatus] = useState<"all" | "unused" | "used" | "disabled">("all")
	const [batch, setBatch] = useState("")
	const [page, setPage] = useState(0)
	useEffect(() => setPage(0), [status, batch])
	const list = useApi<{ codes: Code[]; total: number; quotaPerUnit: number }>(withQuery("/api/admin/redemption", { status, batch, limit: SIZE, skip: page * SIZE }), { keep: true })
	const confirm = useConfirm()
	const notify = useToast()
	const [fresh, setFresh] = useState<Batch | null>(null)
	const [form, setForm] = useState<{ count: string; quota: number | null; expiresAt: string } | null>(null)
	const [formError, setFormError] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const per = list.data?.quotaPerUnit ?? 500_000
	const rows = list.data?.codes ?? []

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
		if (!form) return
		void run(async () => {
			if (!form.quota) throw new Error("Give the codes a value above zero.")
			const made = await api.post<{ batchId: string; codes: string[] }>("/api/admin/redemption", {
				count: Number(form.count),
				quota: form.quota,
				expiresAt: expiryFrom(form.expiresAt, true),
			})
			setFresh({ ...made, worth: form.quota })
			setForm(null)
			window.scrollTo({ top: 0 })
		}, setFormError)
	}
	async function revoke(path: string, title: string) {
		if (!(await confirm({ title, description: "Unused codes stop working for good. Codes already redeemed keep their credit.", action: "Revoke", danger: true }))) return
		void run(async () => {
			const { revoked } = await api.remove<{ revoked: number }>(path)
			notify(`${revoked} ${revoked === 1 ? "code" : "codes"} revoked.`)
		})
	}

	return (
		<>
			<PageHeader
				eyebrow="manage"
				title="Credit codes"
				description="Single-use codes that top up whoever redeems them, from their own account page."
				actions={
					<>
						<RefreshButton onClick={list.reload} loading={list.loading} />
						<button className="btn btn-primary" type="button" disabled={Boolean(fresh)} onClick={() => { setForm({ count: "5", quota: per, expiresAt: "" }); setFormError("") }}><Plus size={16} />Make codes</button>
					</>
				}
			/>
			<ErrorNote message={error || list.error} />
			{fresh ? (
				<section className="section fresh-codes">
					<Callout tone="ok"><strong>{fresh.codes.length} {fresh.codes.length === 1 ? "code" : "codes"} worth {formatUsd(quotaToUsd(fresh.worth, per))} each.</strong> This is the only time they are shown, so save them before you leave.</Callout>
					<pre className="code">{fresh.codes.join("\n")}</pre>
					<div className="form-foot">
						<CopyButton value={fresh.codes.join("\n")} label="Copy all" />
						<button type="button" className="btn btn-small" onClick={() => saveText(`credit-codes-${fresh.batchId}.txt`, fresh.codes.join("\n") + "\n")}><Download size={15} />Download</button>
						<button type="button" className="btn btn-small btn-primary" onClick={() => setFresh(null)}>I have saved them</button>
					</div>
				</section>
			) : null}
			<Panel>
				<div className="toolbar">
					<Segmented label="Filter by state" value={status} onChange={setStatus} options={[["all", "All"], ["unused", "Unused"], ["used", "Redeemed"], ["disabled", "Revoked"]]} />
					{batch ? (
						<>
							<button type="button" className="pref-choice" aria-pressed="true" onClick={() => setBatch("")}>Batch {batch.slice(0, 6)} ✕</button>
							<button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => revoke("/api/admin/redemption/batch/" + batch, "Revoke the rest of this batch?")}><Ban size={15} />Revoke unused</button>
						</>
					) : null}
				</div>
				{!list.data || (list.loading && !rows.length) ? (list.loading ? <Loading rows={5} /> : null) : rows.length ? (
					<DataTable
						label="Credit codes, newest first"
						rows={rows}
						busy={list.loading}
						rowKey={(row) => row._id}
						resting={(row) => row.status !== "unused"}
						columns={[
							{ key: "code", label: "Code", render: (row) => <><code>{row.codePrefix ?? ""}…</code>{row.batchId ? <button type="button" className="link-button small" onClick={() => setBatch(row.batchId ?? "")}>batch {row.batchId.slice(0, 6)}</button> : null}</> },
							{ key: "value", label: "Worth", num: true, render: (row) => <Money quota={row.quota} per={per} /> },
							{ key: "state", label: "State", render: (row) => <Pill tone={row.status === "disabled" ? "idle" : statusTone(row.status)} dot quiet={row.status === "unused"}>{row.status === "used" ? "redeemed" : row.status === "disabled" ? "revoked" : row.expiresAt && new Date(row.expiresAt) < new Date() ? "expired" : "unused"}</Pill> },
							{ key: "by", label: "Redeemed by", render: (row) => (row.usedBy ? <>{row.usedByName ?? "deleted user"}<span className="hint">{formatDate(row.usedAt)}</span></> : <span className="hint">nobody</span>) },
							{ key: "made", label: "Made", render: (row) => <span className="hint">{formatDate(row.createdAt)}{row.expiresAt ? <><br />until {formatDate(row.expiresAt)}</> : null}</span> },
							{ key: "do", label: "", plain: true, num: true, render: (row) => (row.status === "unused" ? <div className="row-actions"><button type="button" className="icon-btn icon-danger" title="Revoke" aria-label={`Revoke code ${row.codePrefix}`} disabled={busy} onClick={() => revoke("/api/admin/redemption/" + row._id, `Revoke ${row.codePrefix}…?`)}><Ban size={16} /></button></div> : null) },
						]}
					/>
				) : (
					<Empty spot={status === "all" && !batch ? "jar" : "box"} cat="ginger">
						<h3>{status === "all" && !batch ? "No codes yet" : "Nothing in this state"}</h3>
						<p>Make a few and send them to people. Each works once.</p>
						{status === "all" && !batch ? <button type="button" className="btn btn-primary" onClick={() => { setForm({ count: "5", quota: per, expiresAt: "" }); setFormError("") }}><Gift size={16} />Make codes</button> : null}
					</Empty>
				)}
				{list.data ? <Pager page={page} size={SIZE} total={list.data.total} loading={list.loading} onPage={setPage} noun={list.data.total === 1 ? "code" : "codes"} /> : null}
			</Panel>
			<Dialog open={Boolean(form)} title="Make codes" onClose={() => setForm(null)}>
				{form ? (
					<form onSubmit={create}>
						<div className="dialog-body">
							<ErrorNote message={formError} />
							<div className="field"><label htmlFor="code-count">How many?</label><input id="code-count" data-autofocus type="number" min={1} max={500} step={1} required value={form.count} onChange={(event) => setForm({ ...form, count: event.target.value })} /><span className="hint">Up to 500 at a time.</span></div>
							<AmountField label="Worth, each" per={per} units={form.quota} required onChange={(quota) => setForm({ ...form, quota })} presets={[1, 5, 10, 25]} hint={form.quota && Number(form.count) > 0 ? `${formatUsd(quotaToUsd(form.quota * Number(form.count), per))} in total.` : undefined} />
							<div className="field"><label htmlFor="code-expiry">Valid until <span className="hint">(optional)</span></label><input id="code-expiry" type="datetime-local" value={form.expiresAt} onChange={(event) => setForm({ ...form, expiresAt: event.target.value })} /></div>
						</div>
						<div className="dialog-actions">
							<button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
							<button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Making…" : "Make codes"}</button>
						</div>
					</form>
				) : null}
			</Dialog>
		</>
	)
}
