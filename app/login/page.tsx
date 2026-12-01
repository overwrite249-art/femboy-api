import { Suspense } from "react"
import { enabledOAuthProviders } from "../../lib/admin/oauth-providers.ts"
import LoginForm from "./form.tsx"
export const dynamic = "force-dynamic"
export const metadata = { title: "Sign in · femboy api" }
export default function LoginPage() {
	// Only providers with both a client id and secret configured are offered.
	const providers = enabledOAuthProviders()
	return (
		<Suspense
			fallback={
				<main className="auth auth-loading">
					<p role="status">Loading sign-in…</p>
				</main>
			}
		>
			<LoginForm providers={providers} />
		</Suspense>
	)
}
