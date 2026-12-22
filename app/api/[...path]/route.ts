import { notFound } from "../../../lib/http/errors.ts"
import { errorResponse } from "../../../lib/http/respond.ts"

/**
 * Every API address that no other route claims. Without this a typo in a base
 * URL answered with the site's HTML page, which SDKs report as a parse error
 * instead of the actual problem.
 */
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

async function unknown(req: Request): Promise<Response> {
	const { pathname } = new URL(req.url)
	const wire = pathname.includes("/v1beta/") ? "gemini" : req.headers.has("anthropic-version") ? "anthropic" : "openai"
	return errorResponse(notFound(`no such endpoint: ${req.method} ${pathname.replace(/^\/api(?=\/v1)/, "").slice(0, 200)}`), wire, {})
}

export { unknown as GET, unknown as POST, unknown as PUT, unknown as PATCH, unknown as DELETE }
