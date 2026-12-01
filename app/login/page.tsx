import { Suspense } from "react"
import { enabledOAuthProviders } from "../../lib/admin/oauth-providers.ts"
import { publicSiteSettings } from "../../lib/site/settings.ts"
import LoginForm from "./form.tsx"
export const dynamic = "force-dynamic"
export const metadata = { title: "Sign in" }
export default async function LoginPage() {
	// Only providers with both a client id and secret configured are offered.
	const providers = enabledOAuthProviders()
	const site = await publicSiteSettings()
	return (
		<Suspense
			fallback={
				<main className="auth auth-loading">
					<p role="status">Loading sign-in…</p>
				</main>
			}
		>
			<LoginForm
				providers={providers}
				registration={site.registration}
				notice={site.loginNotice}
				// Never hide the only way in: password stays when no provider exists.
				hidePassword={site.hidePasswordLogin && providers.length > 0}
			/>
		</Suspense>
	)
}
