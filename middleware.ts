import type { NextRequest } from "next/server"

/**
 * CORS preflight for the public relay surface.
 *
 * Browser SDKs (openai with dangerouslyAllowBrowser, @anthropic-ai/sdk with
 * direct browser access, Google's web SDK) send an OPTIONS preflight before
 * every call. The route handlers only export POST/GET, so without this the
 * preflight got Next's default answer with no CORS headers and every browser
 * call failed before it was sent.
 *
 * Wildcard origin is safe here for the same reason it is on the responses:
 * the relay authenticates with a bearer key, never with cookies. The console
 * and admin routes are deliberately not matched.
 */
const ALLOWED_HEADERS = [
	"authorization",
	"content-type",
	"accept",
	"x-api-key",
	"api-key",
	"x-goog-api-key",
	"x-goog-api-client",
	"anthropic-version",
	"anthropic-beta",
	"anthropic-dangerous-direct-browser-access",
	"openai-beta",
	"openai-organization",
	"openai-project",
	"mj-api-secret",
	"x-stainless-arch",
	"x-stainless-lang",
	"x-stainless-os",
	"x-stainless-package-version",
	"x-stainless-retry-count",
	"x-stainless-runtime",
	"x-stainless-runtime-version",
	"x-stainless-timeout",
	"x-stainless-helper-method",
	"x-stainless-async",
]

const HEADER_NAME = /^[a-z0-9-]{1,64}$/

function allowHeaders(request: NextRequest): string {
	const requested = (request.headers.get("access-control-request-headers") ?? "")
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => HEADER_NAME.test(name))
	return [...new Set([...ALLOWED_HEADERS, ...requested])].slice(0, 64).join(", ")
}

export function middleware(request: NextRequest): Response | undefined {
	if (request.method !== "OPTIONS") return undefined
	return new Response(null, {
		status: 204,
		headers: {
			"access-control-allow-origin": "*",
			"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
			"access-control-allow-headers": allowHeaders(request),
			"access-control-expose-headers": "x-fbapi-request-id, x-fbapi-error-code, retry-after, x-request-id",
			"access-control-max-age": "86400",
			vary: "access-control-request-headers",
		},
	})
}

export const config = {
	matcher: [
		"/v1/:path*",
		"/v1beta/:path*",
		"/api/v1/:path*",
		"/api/v1beta/:path*",
		"/mj/:path*",
		"/api/mj/:path*",
		"/suno/:path*",
		"/api/suno/:path*",
		"/kling/:path*",
		"/api/kling/:path*",
		"/jimeng/:path*",
		"/api/jimeng/:path*",
		"/vidu/:path*",
		"/api/vidu/:path*",
		"/dify/:path*",
		"/api/dify/:path*",
	],
}
