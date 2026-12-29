"use client"
import { useEffect, useRef, useState } from "react"
import type { FormEvent, KeyboardEvent } from "react"
import Link from "next/link"
import { ArrowUp, CircleStop, Code2, Eraser, KeyRound, ShieldCheck, SlidersHorizontal } from "lucide-react"
import { CopyButton } from "../../components/interface.tsx"
import { Cat } from "../../components/cats.tsx"
import { curlExample } from "../../../lib/console/client-utils.ts"
import { readBoundedResponse, readChatStream, responseMessage } from "../../../lib/console/playground.ts"
import { useOrigin } from "../quickstart.tsx"
import { Empty, ErrorNote, PageHeader, Panel, Pill, formatNumber, useApi } from "../ui.tsx"

type Turn = { role: "user" | "assistant"; content: string; note?: string; failed?: boolean }
const STARTERS = ["Explain how an API gateway works in three short sentences.", "Write a Python function that checks for palindromes.", "Suggest five names for a sleepy grey cat."]
const TIMEOUT_MS = 120_000

export default function PlaygroundPage() {
	const [key, setKey] = useState("")
	const [model, setModel] = useState("")
	const [system, setSystem] = useState("")
	const [limit, setLimit] = useState("512")
	const [temperature, setTemperature] = useState("")
	const [draft, setDraft] = useState("")
	const [turns, setTurns] = useState<Turn[]>([])
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState("")
	const [code, setCode] = useState(false)
	const account = useApi<{ models: string[] }>("/api/admin/me")
	const origin = useOrigin()
	const controller = useRef<AbortController | null>(null)
	const log = useRef<HTMLDivElement>(null)
	useEffect(() => () => controller.current?.abort(), [])
	useEffect(() => {
		// Follow the answer, unless the reader has scrolled up to read.
		const box = log.current
		if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 160) box.scrollTop = box.scrollHeight
	}, [turns])

	const build = (messages: Turn[]) => ({
		model: model.trim() || "YOUR_MODEL",
		messages: [
			...(system.trim() ? [{ role: "system", content: system.trim() }] : []),
			// A question that failed is left out together with its error.
			...messages.filter((turn, index) => turn.content && !turn.failed && !messages[index + 1]?.failed).map(({ role, content }) => ({ role, content })),
		],
		max_tokens: Math.min(4096, Math.max(1, Math.floor(Number(limit)) || 512)),
		...(temperature === "" ? {} : { temperature: Number(temperature) }),
	})

	async function send(text: string) {
		const content = text.trim()
		if (busy || !content) return
		if (!key.trim() || !model.trim()) {
			setError(!key.trim() ? "Paste a gateway key first." : "Choose a model first.")
			document.getElementById(!key.trim() ? "play-key" : "play-model")?.focus()
			return
		}
		const history: Turn[] = [...turns, { role: "user", content }]
		setDraft("")
		setError("")
		setCode(false)
		setTurns([...history, { role: "assistant", content: "" }])
		setBusy(true)
		const abort = new AbortController()
		controller.current = abort
		let late = false
		const timer = setTimeout(() => { late = true; abort.abort() }, TIMEOUT_MS)
		const started = performance.now()
		let answer = "", tokens: number | undefined, frame = 0
		// A piece still waiting for its frame would otherwise be drawn after the
		// result, and wipe the note, the error mark or both.
		const show = (patch: Partial<Turn>) => { cancelAnimationFrame(frame); frame = 0; setTurns([...history, { role: "assistant", content: answer, ...patch }]) }
		const took = () => `${((performance.now() - started) / 1000).toFixed(1)} s${tokens ? `, ${formatNumber(tokens)} tokens` : ""}`
		try {
			const response = await fetch("/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer " + key.trim() },
				credentials: "omit",
				redirect: "error",
				cache: "no-store",
				signal: abort.signal,
				body: JSON.stringify({ ...build(history), stream: true, stream_options: { include_usage: true } }),
			})
			if (response.ok && response.headers.get("content-type")?.includes("event-stream")) {
				await readChatStream(response, (chunk) => {
					answer += chunk.text
					tokens = chunk.tokens ?? tokens
					// At most one render per frame, however fast the pieces arrive.
					if (!frame) frame = requestAnimationFrame(() => { frame = 0; show({}) })
				})
				show(answer ? { note: took() } : { content: "The model returned an empty answer.", failed: true, note: took() })
			} else {
				const text = await readBoundedResponse(response)
				let parsed: unknown = null
				try {
					parsed = JSON.parse(text)
				} catch {
					/* Shown as plain text, never as HTML. */
				}
				answer = parsed ? responseMessage(parsed) : text || "Empty response."
				show({ failed: !response.ok, note: `HTTP ${response.status}, ${took()}` })
			}
		} catch (cause) {
			const stopped = abort.signal.aborted
			const why = late ? "No answer within two minutes" : stopped ? "Stopped" : cause instanceof Error && !/fetch|network|load failed/i.test(cause.message) ? cause.message : "The request could not be completed. Check your connection."
			// What already arrived is kept: it was paid for.
			if (answer) show({ note: late ? "Cut off after two minutes" : stopped ? why : `Ended early: ${why}` })
			else {
				answer = late ? `${why}. The provider may still have charged for it.` : stopped ? "Stopped before anything arrived. The provider may still have charged for it." : why
				show({ failed: true })
			}
		} finally {
			clearTimeout(timer)
			controller.current = null
			setBusy(false)
		}
	}
	function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
		event.preventDefault()
		void send(draft)
	}
	const sample = curlExample(origin, { ...build([...turns.filter((turn) => turn.role === "user").slice(-1), ...(turns.length ? [] : [{ role: "user" as const, content: draft || "Hello!" }])]), stream: false })

	return (
		<>
			<PageHeader
				eyebrow="workspace"
				title="Playground"
				description="Talk to a model through the gateway. These are real requests and spend the key owner's balance."
				actions={<Link href="/console/docs" className="btn"><Code2 size={16} />Code examples</Link>}
			/>
			<div className="play-grid">
				<Panel title="Setup">
					<div className="play-setup">
						<div className="field">
							<label htmlFor="play-key"><KeyRound size={14} /> Gateway key</label>
							<input id="play-key" type="password" autoComplete="off" spellCheck={false} value={key} maxLength={512} placeholder="sk-…" onChange={(event) => { setKey(event.target.value); setError("") }} />
							<span className="hint">Kept on this page only and gone when you leave.</span>
						</div>
						<div className="field">
							<label htmlFor="play-model">Model</label>
							<input id="play-model" list="play-models" value={model} maxLength={200} placeholder={account.data?.models[0] ?? "gpt-5-mini"} onChange={(event) => { setModel(event.target.value); setError("") }} />
							<datalist id="play-models">{(account.data?.models ?? []).map((name) => <option key={name} value={name} />)}</datalist>
							{account.data?.models.length ? (
								<div className="amount-presets">{account.data.models.slice(0, 6).map((name) => <button key={name} type="button" className="pref-choice mono" aria-pressed={model === name} onClick={() => { setModel(name); setError("") }}>{name}</button>)}</div>
							) : null}
						</div>
						<details className="disclosure">
							<summary><SlidersHorizontal size={14} /> More settings</summary>
							<div>
								<div className="field"><label htmlFor="play-system">Instructions for the model</label><textarea id="play-system" rows={3} maxLength={4000} value={system} placeholder="You are a helpful assistant." onChange={(event) => setSystem(event.target.value)} /></div>
								<div className="form">
									<div className="field"><label htmlFor="play-limit">Longest answer</label><input id="play-limit" type="number" min={1} max={4096} value={limit} onChange={(event) => setLimit(event.target.value)} /><span className="hint">In tokens, up to 4,096.</span></div>
									<div className="field"><label htmlFor="play-temp">Temperature</label><input id="play-temp" type="number" min={0} max={2} step={0.1} value={temperature} placeholder="Default" onChange={(event) => setTemperature(event.target.value)} /></div>
								</div>
							</div>
						</details>
						<p className="privacy-note"><ShieldCheck size={16} />Nothing you type here is saved in this browser or in the usage log.</p>
					</div>
				</Panel>
				<Panel
					title="Chat"
					actions={
						<div className="row-actions push-right">
							<button type="button" className="btn btn-small" aria-pressed={code} onClick={() => setCode(!code)}><Code2 size={15} />{code ? "Back to chat" : "As cURL"}</button>
							<button type="button" className="btn btn-small" disabled={busy || !turns.length} onClick={() => { setTurns([]); setError("") }}><Eraser size={15} />Clear</button>
						</div>
					}
				>
					<div className="chat">
						{code ? (
							<div className="code-window">
								<div className="code-window-head"><span className="hint">Uses $FEMBOY_API_KEY, not the key you typed</span><CopyButton value={sample} label="Copy cURL" iconOnly /></div>
								<pre className="code">{sample}</pre>
							</div>
						) : (
							<div className="chat-log" ref={log} role="log" aria-label="Conversation">
								{turns.length ? turns.map((turn, index) => (
									<div className="chat-turn" data-role={turn.role} data-failed={turn.failed || undefined} key={index}>
										{turn.role === "assistant" ? <Cat className="chat-cat" color="lavender" pose="sit" /> : null}
										<div>
											<div className="chat-bubble">{turn.content || <span className="chat-typing" aria-label="Waiting for the first words"><i /><i /><i /></span>}</div>
											{turn.note || (turn.role === "assistant" && turn.content && !busy) ? (
												<div className="chat-note">{turn.note ? (turn.failed ? <Pill tone="bad">{turn.note}</Pill> : turn.note) : null}{turn.role === "assistant" && turn.content && !turn.failed ? <CopyButton value={turn.content} label="Copy answer" iconOnly /> : null}</div>
											) : null}
										</div>
									</div>
								)) : (
									<Empty spot="chat" cat="lavender">
										<h3>Say something</h3>
										<p>Paste a key, pick a model and send a message.</p>
										<div className="starters">{STARTERS.map((text) => <button key={text} type="button" className="pref-choice" onClick={() => { setDraft(text); document.getElementById("play-draft")?.focus() }}>{text}</button>)}</div>
									</Empty>
								)}
							</div>
						)}
						<ErrorNote message={error} />
						<form className="chat-form" onSubmit={(event: FormEvent) => { event.preventDefault(); void send(draft) }}>
							<label className="sr-only" htmlFor="play-draft">Your message</label>
							<textarea id="play-draft" rows={2} maxLength={16000} value={draft} placeholder="Your message. Enter sends, Shift+Enter starts a new line." onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey} />
							{busy ? (
								<button type="button" className="btn btn-danger" onClick={() => controller.current?.abort()}><CircleStop size={17} />Stop</button>
							) : (
								<button type="submit" className="btn btn-primary" disabled={!draft.trim()}><ArrowUp size={17} />Send</button>
							)}
						</form>
					</div>
				</Panel>
			</div>
		</>
	)
}
