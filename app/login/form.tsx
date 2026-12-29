"use client"

import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import { ArrowLeft, Eye, EyeOff } from "lucide-react"
import { Brand, ThemePicker } from "../components/interface.tsx"
import { PROVIDER_TINT, ProviderIcon } from "../components/provider-icons.tsx"
import { Cat } from "../components/cats.tsx"
import { SoftImage } from "../components/depth.tsx"
import { signInError } from "../../lib/console/sign-in-errors.ts"
import { safeRedirect } from "../../lib/http/redirect.ts"

export default function LoginForm({
	providers,
	registration = false,
	notice = "",
	hidePassword = false,
}: {
	providers: Array<{ id: string; label: string }>
	registration?: boolean
	notice?: string
	hidePassword?: boolean
}) {
	const router = useRouter()
	const params = useSearchParams()
	const next = safeRedirect(params.get("redirect"))

	const [username, setUsername] = useState("")
	const [password, setPassword] = useState("")
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [checking, setChecking] = useState(true)
	const [visible, setVisible] = useState(false)
	const oauthError = params.get("error")
	const [mode, setMode] = useState<"signin" | "signup">("signin")
	const [email, setEmail] = useState("")
	// Operators can still reach the password form when it is hidden.
	const showPassword = !hidePassword || params.get("password") === "1"

	useEffect(() => {
		let cancelled = false
		fetch("/api/auth/session", { credentials: "same-origin" })
			.then(async (response) => {
				if (cancelled || !response.ok) return
				const body = (await response.json()) as { user?: unknown }
				if (body.user) router.replace(next)
			})
			.catch(() => undefined)
			.finally(() => {
				if (!cancelled) setChecking(false)
			})
		return () => {
			cancelled = true
		}
	}, [router, next])

	async function submit(event: FormEvent) {
		event.preventDefault()
		if (busy || checking) return
		setBusy(true)
		setError("")
		try {
			const response = await fetch(mode === "signup" ? "/api/auth/register" : "/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				credentials: "same-origin",
				redirect: "error",
				body: JSON.stringify(
					mode === "signup" ? { username, password, email: email || undefined } : { username, password },
				),
			})
			if (response.ok) {
				// Stays busy: the console takes a moment to open, and a second
				// press meanwhile would sign in twice or sign up again.
				router.replace(next)
				return
			}
			const text = await response.text()
			let message = "these credentials are not valid"
			try {
				const parsed = JSON.parse(text) as { error?: { message?: string } }
				if (parsed.error?.message) message = parsed.error.message
			} catch {
				// keep the generic message
			}
			setError(message)
		} catch {
			setError("the gateway could not be reached")
		}
		setBusy(false)
	}

	return (
		<main className="auth">
			<div className="auth-tools">
				<Link className="subtle-link" href="/">
					<ArrowLeft size={16} />
					Back to home
				</Link>
				<ThemePicker />
			</div>
			<div className="auth-art">
				<div className="auth-art-copy">
					<span className="auth-art-hand">welcome back</span>
					<p className="auth-art-title">
						Your channels, keys and balances are right where you left them.
					</p>
					<p className="auth-art-note">
						Sign in to manage providers, issue gateway keys and follow usage
						for this deployment.
					</p>
				</div>
				<figure className="auth-art-figure" aria-hidden="true">
					<Cat className="cat-on-rack" pose="loaf" color="ginger" />
					<SoftImage src="/images/coat-rack.webp" width={438} height={760} puff={0.72} turn={0.6} eager />
				</figure>
			</div>
			<div className="auth-panel">
				<Link className="auth-brand" href="/">
					<Brand />
				</Link>
				<form className="auth-card" onSubmit={submit}>
					<div className="auth-head">
						<span className="auth-kicker">{mode === "signup" ? "New here" : "Console access"}</span>
						<h1 className="auth-title">{mode === "signup" ? "Create an account" : "Sign in"}</h1>
						<p>
							The console manages provider channels, gateway keys, balances and
							usage for this deployment.
						</p>
					</div>
					{params.get("changed") && !error ? <p className="auth-ok" role="status">Password saved. Sign in with the new one.</p> : null}
					{error || oauthError ? (
						<div className="auth-error" role="alert">
							{error || signInError(oauthError ?? "")}
						</div>
					) : null}
					{showPassword ? (
						<>
					<div className="field">
						<label htmlFor="username">Username</label>
						<input
							id="username"
							name="username"
							autoComplete="username"
							value={username}
							onChange={(event) => setUsername(event.target.value)}
							required
							maxLength={64}
						/>
					</div>
					{mode === "signup" ? (
						<div className="field">
							<label htmlFor="email">Email <span className="hint">(optional)</span></label>
							<input
								id="email"
								name="email"
								type="email"
								autoComplete="email"
								value={email}
								onChange={(event) => setEmail(event.target.value)}
								maxLength={254}
							/>
						</div>
					) : null}
					<div className="field">
						<label htmlFor="password">Password</label>
						<div className="password-field">
							<input
								id="password"
								name="password"
								type={visible ? "text" : "password"}
								autoComplete={mode === "signup" ? "new-password" : "current-password"}
								minLength={mode === "signup" ? 10 : undefined}
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								required
								maxLength={1024}
							/>
							<button
								className="icon-btn"
								type="button"
								aria-label={visible ? "Hide password" : "Show password"}
								aria-pressed={visible}
								onClick={() => setVisible(!visible)}
							>
								{visible ? <EyeOff size={18} /> : <Eye size={18} />}
							</button>
						</div>
					</div>
					<button
						className="btn btn-primary"
						type="submit"
						disabled={busy || checking}
					>
						{busy
							? mode === "signup" ? "Creating account…" : "Signing in…"
							: checking ? "Checking session…" : mode === "signup" ? "Create account" : "Sign in"}
					</button>
						</>
					) : null}
					{providers.length > 0 ? (
						<>
							{showPassword ? <div className="auth-divider">or continue with</div> : null}
							<div
								className={
									"oauth-grid" + (providers.length === 1 ? " oauth-grid-single" : "")
								}
							>
								{providers.map((provider) => (
									<a
										key={provider.id}
										className="btn oauth-btn"
										style={{ ["--brand" as string]: PROVIDER_TINT[provider.id] ?? "var(--accent)" }}
										href={
											"/api/auth/" +
											provider.id +
											"?redirect=" +
											encodeURIComponent(next)
										}
									>
										<span className="oauth-mark">
											<ProviderIcon id={provider.id} size={17} />
										</span>
										<span>{provider.label}</span>
									</a>
								))}
							</div>
						</>
					) : null}
					{registration && showPassword ? (
						<p className="auth-switch">
							{mode === "signup" ? "Already have an account?" : "No account yet?"}{" "}
							<button
								type="button"
								className="link-button"
								onClick={() => {
									setMode(mode === "signup" ? "signin" : "signup")
									setError("")
								}}
							>
								{mode === "signup" ? "Sign in" : "Create one"}
							</button>
						</p>
					) : null}
					{notice ? <p className="auth-notice">{notice}</p> : null}
				</form>
				<dl className="auth-facts">
					<div>
						<dt>Session</dt>
						<dd>
							Console sessions are separate from API keys. This password never
							authenticates model requests.
						</dd>
					</div>
					<div>
						<dt>First run</dt>
						<dd>
							The first administrator is created out of band. See the{" "}
							<Link className="link" href="/setup">
								deployment guide
							</Link>
							.
						</dd>
					</div>
				</dl>
			</div>
		</main>
	)
}
