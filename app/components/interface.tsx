"use client"

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react"
import type { FocusEvent, MouseEvent, ReactNode } from "react"
import { createPortal } from "react-dom"
import {
	Check,
	CircleAlert,
	CircleCheck,
	Copy,
	Monitor,
	Moon,
	ShieldAlert,
	Sun,
	X,
} from "lucide-react"
import { fallbacks, measureEffects } from "./preferences.tsx"

type Theme = "system" | "light" | "dark"
const ThemeContext = createContext<{
	theme: Theme
	setTheme: (theme: Theme) => void
	resetTheme: () => void
}>({ theme: "system", setTheme: () => {}, resetTheme: () => {} })
type Notify = (message: string, tone?: "ok" | "bad") => void
type Toast = { id: number; message: string; tone: "ok" | "bad" }
const ToastContext = createContext<Notify>(() => {})
const SiteNameContext = createContext("femboy api")

/** The operator's site name (Site settings), for wordmarks. */
export const useSiteName = () => useContext(SiteNameContext)

/** Splits "femboy api" into a main word and a tinted last word. */
export function splitSiteName(name: string): [string, string] {
	const trimmed = name.trim() || "femboy api"
	const space = trimmed.lastIndexOf(" ")
	return space > 0 ? [trimmed.slice(0, space), trimmed.slice(space)] : [trimmed, ""]
}
type Confirmation = {
	title: string
	description: string
	action?: string
	danger?: boolean
}
const ConfirmContext = createContext<
	(options: Confirmation) => Promise<boolean>
>(async () => false)

/**
 * Open dialogs, oldest first. Everything outside the newest one is covered by
 * its backdrop and cannot be clicked, so messages have to be shown inside it.
 */
let openDialogs: HTMLDialogElement[] = []
const dialogListeners = new Set<() => void>()
function trackDialog(dialog: HTMLDialogElement, open: boolean) {
	openDialogs = openDialogs.filter((entry) => entry !== dialog)
	if (open) openDialogs.push(dialog)
	for (const listener of dialogListeners) listener()
}
function useTopDialog(): HTMLDialogElement | null {
	return useSyncExternalStore(
		(listener) => {
			dialogListeners.add(listener)
			return () => dialogListeners.delete(listener)
		},
		() => openDialogs.at(-1) ?? null,
		() => null,
	)
}

export function InterfaceProvider({ children, siteName = "femboy api" }: { children: ReactNode; siteName?: string }) {
	const [theme, updateTheme] = useState<Theme>("system")
	const [toasts, setToasts] = useState<Toast[]>([])
	const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
	const resolveRef = useRef<((answer: boolean) => void) | null>(null)
	const toastId = useRef(0)
	useEffect(() => measureEffects(), [])
	useEffect(() => {
		try {
			const saved = localStorage.getItem("femboy-ui-theme")
			// No choice yet: reflect the operator default the boot script applied.
			const current = saved ?? document.documentElement.dataset.theme
			if (current === "light" || current === "dark") updateTheme(current)
		} catch {
			/* UI preferences are optional. */
		}
		return () => {
			resolveRef.current?.(false)
		}
	}, [])
	const setTheme = useCallback((value: Theme) => {
		updateTheme(value)
		document.documentElement.dataset.theme = value
		try {
			localStorage.setItem("femboy-ui-theme", value)
		} catch {
			/* Private mode may block storage. */
		}
	}, [])
	const resetTheme = useCallback(() => {
		const value = fallbacks().theme
		updateTheme(value)
		document.documentElement.dataset.theme = value
		try {
			localStorage.removeItem("femboy-ui-theme")
		} catch {
			/* Private mode may block storage. */
		}
	}, [])
	const dismiss = useCallback((id: number) => {
		setToasts((current) => current.filter((toast) => toast.id !== id))
	}, [])
	const notify = useCallback<Notify>((message, tone = "ok") => {
		toastId.current += 1
		const id = toastId.current
		// Three at most: older news makes room instead of being overwritten.
		setToasts((current) => [...current.slice(-2), { id, message, tone }])
		setTimeout(() => dismiss(id), tone === "bad" ? 8000 : 4500)
	}, [dismiss])
	const confirm = useCallback(
		(options: Confirmation) =>
			new Promise<boolean>((resolve) => {
				resolveRef.current?.(false)
				resolveRef.current = resolve
				setConfirmation(options)
			}),
		[],
	)
	const topDialog = useTopDialog()
	const messages = (
		<div className="toast-region" role="status" aria-live="polite">
			{toasts.map((toast) => (
				<div className="toast" data-tone={toast.tone} key={toast.id}>
					{toast.tone === "bad" ? <CircleAlert size={18} /> : <CircleCheck size={18} />}
					<span>{toast.message}</span>
					<button
						type="button"
						className="icon-btn"
						aria-label="Dismiss notification"
						onClick={() => dismiss(toast.id)}
					>
						<X size={16} />
					</button>
				</div>
			))}
		</div>
	)
	function answer(value: boolean) {
		resolveRef.current?.(value)
		resolveRef.current = null
		setConfirmation(null)
	}
	return (
		<SiteNameContext.Provider value={siteName}>
		<ThemeContext.Provider value={{ theme, setTheme, resetTheme }}>
			<ToastContext.Provider value={notify}>
				<ConfirmContext.Provider value={confirm}>
					{children}
					{topDialog ? createPortal(messages, topDialog) : messages}
					<Dialog
						open={Boolean(confirmation)}
						title={confirmation?.title ?? "Confirm action"}
						onClose={() => answer(false)}
					>
						<div
							className={
								"dialog-symbol" + (confirmation?.danger ? " danger" : "")
							}
						>
							<ShieldAlert size={24} />
						</div>
						<p className="dialog-copy">{confirmation?.description}</p>
						<div className="dialog-actions">
							<button
								className="btn"
								type="button"
								data-autofocus
								onClick={() => answer(false)}
							>
								Cancel
							</button>
							<button
								className={
									"btn " +
									(confirmation?.danger ? "btn-danger-solid" : "btn-primary")
								}
								type="button"
								onClick={() => answer(true)}
							>
								{confirmation?.action ?? "Confirm"}
							</button>
						</div>
					</Dialog>
				</ConfirmContext.Provider>
			</ToastContext.Provider>
		</ThemeContext.Provider>
		</SiteNameContext.Provider>
	)
}
/** The chosen theme, plus whether the page is dark right now. */
export function useTheme() {
	const { theme, setTheme, resetTheme } = useContext(ThemeContext)
	const [systemDark, setSystemDark] = useState(false)
	useEffect(() => {
		const query = window.matchMedia("(prefers-color-scheme: dark)")
		const update = () => setSystemDark(query.matches)
		update()
		query.addEventListener("change", update)
		return () => query.removeEventListener("change", update)
	}, [])
	return { theme, setTheme, resetTheme, dark: theme === "dark" || (theme === "system" && systemDark) }
}
export const useToast = () => useContext(ToastContext)
export const useConfirm = () => useContext(ConfirmContext)

/** A clothes hanger, drawn on the same 32px grid as the icon set. */
export function HangerMark({ size = 20 }: { size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 32 32"
			aria-hidden="true"
			focusable="false"
		>
			<path
				d="M12.6 8.7A3.4 3.4 0 1 1 17.3 11.8C16.4 12.2 16 12.8 16 13.7M16 13.7C12.6 15.9 8.8 18.5 5.3 21C3.8 22.1 4.5 24.2 6.3 24.2H25.700C27.5 24.2 28.2 22.1 26.7 21C23.2 18.5 19.4 15.9 16 13.7Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="2.4"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	)
}

export function Brand({ compact = false }: { compact?: boolean }) {
	const [main, suffix] = splitSiteName(useSiteName())
	return (
		<span className="brand">
			<span className="brand-mark" aria-hidden="true">
				<HangerMark />
			</span>
			{!compact ? (
				<span className="brand-name">
					{main}
					{suffix ? <span className="brand-api">{suffix}</span> : null}
				</span>
			) : null}
		</span>
	)
}

export function ThemePicker() {
	const { theme, setTheme } = useContext(ThemeContext)
	return (
		<div className="theme-picker" role="group" aria-label="Color theme">
			{(
				[
					["light", Sun, "Light theme"],
					["dark", Moon, "Dark theme"],
					["system", Monitor, "System theme"],
				] as const
			).map(([value, Icon, label]) => (
				<button
					key={value}
					className={theme === value ? "selected" : ""}
					type="button"
					aria-label={label}
					aria-pressed={theme === value}
					title={label}
					onClick={() => setTheme(value)}
				>
					<Icon size={17} />
				</button>
			))}
		</div>
	)
}

export function CopyButton({
	value,
	label = "Copy",
	iconOnly = false,
}: {
	value: string
	label?: string
	iconOnly?: boolean
}) {
	const [copied, setCopied] = useState(false)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
	const notify = useToast()
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current)
		},
		[],
	)
	async function copy() {
		try {
			await navigator.clipboard.writeText(value)
			setCopied(true)
			if (timer.current) clearTimeout(timer.current)
			timer.current = setTimeout(() => setCopied(false), 2200)
		} catch {
			notify(
				"Clipboard access was blocked. Select the text and copy it manually.",
				"bad",
			)
		}
	}
	return (
		<button
			type="button"
			className={iconOnly ? "icon-btn" : "btn btn-small"}
			onClick={copy}
			aria-label={copied ? "Copied" : label}
			title={copied ? "Copied" : label}
		>
			{copied ? <Check size={16} /> : <Copy size={16} />}
			{!iconOnly ? (copied ? "Copied" : label) : null}
		</button>
	)
}

/** On the backdrop, which reports the dialog itself as the target. */
function isOutside(event: MouseEvent<HTMLDialogElement>): boolean {
	if (event.target !== event.currentTarget) return false
	const box = event.currentTarget.getBoundingClientRect()
	return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom
}

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
const isField = (node: EventTarget): node is Field =>
	node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement

export function Dialog({
	open,
	title,
	onClose,
	children,
	className = "",
}: {
	open: boolean
	title: string
	onClose: () => void
	children: ReactNode
	className?: string
}) {
	const ref = useRef<HTMLDialogElement>(null)
	const pressedOutside = useRef(false)
	const opener = useRef<Element | null>(null)
	const titleId = useId()
	const confirm = useConfirm()
	/** Form fields that had the focus, with what was in them before. */
	const touched = useRef(new Map<Field, string>())
	/**
	 * Escape and a click beside the dialog are easy to do by accident. When a
	 * form in it has something typed that was not sent, they ask first; the
	 * close and cancel buttons mean what they say.
	 */
	async function dismiss() {
		const typed = [...touched.current].some(([field, was]) => field.isConnected && field.value !== "" && field.value !== was)
		const refused = ref.current?.querySelector("form .callout-bad")
		if ((typed || refused) && !(await confirm({ title: "Discard what you typed?", description: "It has not been saved.", action: "Discard", danger: true }))) return
		onClose()
	}
	useEffect(() => {
		const dialog = ref.current
		if (!dialog) return
		if (open && !dialog.open) {
			opener.current = document.activeElement
			touched.current.clear()
			dialog.showModal()
			// autoFocus runs before the dialog is shown, when nothing in it can
			// take focus yet, so the field is named here instead. Without one the
			// browser picks the close button; the title is the better place to
			// start reading. A phone would put its keyboard over the form.
			const first = dialog.querySelector<HTMLElement>("[data-autofocus]")
			const covered = first !== null && isField(first) && window.matchMedia("(pointer: coarse)").matches
			;(first && !covered ? first : dialog.querySelector<HTMLElement>(".dialog-head h2"))?.focus()
			trackDialog(dialog, true)
		}
		if (!open && dialog.open) {
			dialog.close()
			trackDialog(dialog, false)
			// When a question about this dialog closes with it, the browser tries
			// to give the focus back while the page is still out of reach.
			const back = opener.current
			requestAnimationFrame(() => {
				const now = document.activeElement
				if ((now === document.body || now?.closest("dialog:not([open])")) && back instanceof HTMLElement) back.focus()
			})
		}
	}, [open])
	useEffect(() => {
		const dialog = ref.current
		return () => {
			if (!dialog || dialog.isConnected) return
			trackDialog(dialog, false)
			// Closing gives focus back to where it was; being taken off the page
			// while open does not, and the keyboard started again from the top.
			if (document.activeElement === document.body && opener.current instanceof HTMLElement) opener.current.focus()
		}
	}, [])
	return (
		<dialog
			ref={ref}
			className={"dialog " + className}
			aria-labelledby={titleId}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return
				event.preventDefault()
				void dismiss()
			}}
			// Chrome closes a dialog by itself on the second Escape in a row,
			// whatever the first one was answered with. Follow it, or the dialog
			// would count as open and never open again.
			onClose={(event) => {
				if (event.target !== event.currentTarget || !open || !ref.current || ref.current.open) return
				trackDialog(ref.current, false)
				onClose()
			}}
			onFocus={(event: FocusEvent<HTMLDialogElement>) => {
				const field = event.target
				if (isField(field) && field.form && !touched.current.has(field)) touched.current.set(field, field.value)
			}}
			onSubmit={() => {
				for (const field of touched.current.keys()) touched.current.set(field, field.value)
			}}
			// Selecting text and letting go past the edge ends in a click on the
			// dialog too. It only counts as "outside" if it also began there.
			onPointerDown={(event) => {
				pressedOutside.current = isOutside(event)
			}}
			onClick={(event) => {
				if (pressedOutside.current && isOutside(event)) void dismiss()
			}}
		>
			<div className="dialog-head">
				<h2 id={titleId} tabIndex={-1}>{title}</h2>
				<button
					type="button"
					className="icon-btn"
					aria-label="Close dialog"
					onClick={onClose}
				>
					<X size={20} />
				</button>
			</div>
			{children}
		</dialog>
	)
}
