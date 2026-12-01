import { publicSiteSettings } from "../../../lib/site/settings.ts"
import { jsonResponse } from "../../../lib/http/respond.ts"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The public, display-only subset of the site settings. */
export async function GET(): Promise<Response> {
	return jsonResponse({ site: await publicSiteSettings() })
}
