import { fileURLToPath } from "node:url"

/**
 * Content-Security-Policy for every page. Scripts and styles may only come
 * from this origin; Next.js needs inline bootstrap scripts and React style
 * attributes, hence 'unsafe-inline' (no 'unsafe-eval' in production). No
 * plugins, no framing, forms only post back here, and fetch() only talks to
 * this origin. Development keeps eval for React Refresh.
 */
const isDev = process.env.NODE_ENV !== "production"
const CSP = [
	"default-src 'self'",
	`script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob: https:",
	"font-src 'self' data:",
	`connect-src 'self'${isDev ? " ws: wss:" : ""}`,
	"media-src 'self' blob: data:",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
	"manifest-src 'self'",
	"worker-src 'self' blob:",
	...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ")

/** @type {import('next').NextConfig} */
const nextConfig = {
	outputFileTracingRoot: fileURLToPath(new URL(".", import.meta.url)),
	reactStrictMode: true,
	poweredByHeader: false,
	logging: {
		fetches: { fullUrl: false },
	},
	experimental: {
		// The relay streams for a long time; keep the proxy from buffering.
		proxyTimeout: 300_000,
	},
	/**
	 * Clients configured with `base_url = https://host/v1` must reach the same
	 * handlers as `/api/v1`. Every route parser reads path segments by name
	 * rather than by index, so it does not matter which form arrives.
	 */
	async rewrites() {
		return [
			{ source: "/v1/:path*", destination: "/api/v1/:path*" },
			{ source: "/v1beta/:path*", destination: "/api/v1beta/:path*" },
			{ source: "/mj/:path*", destination: "/api/mj/:path*" },
			{ source: "/suno/:path*", destination: "/api/suno/:path*" },
			{ source: "/kling/:path*", destination: "/api/kling/:path*" },
			{ source: "/jimeng/:path*", destination: "/api/jimeng/:path*" },
			{ source: "/vidu/:path*", destination: "/api/vidu/:path*" },
			{ source: "/dify/:path*", destination: "/api/dify/:path*" },
		]
	},
	// The gateway is an API surface first. Every response gets hardened headers;
	// the relay routes additionally strip/override these in code (see lib/http/headers.ts).
	async headers() {
		return [
			{
				source: "/:path*",
				headers: [
					{ key: "X-Content-Type-Options", value: "nosniff" },
					{ key: "X-Frame-Options", value: "DENY" },
					{ key: "Referrer-Policy", value: "no-referrer" },
					{
						key: "Strict-Transport-Security",
						value: "max-age=63072000; includeSubDomains; preload",
					},
					{ key: "Cross-Origin-Opener-Policy", value: "same-origin" },
					{ key: "X-Robots-Tag", value: "noindex, nofollow" },
					{ key: "Content-Security-Policy", value: CSP },
					{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=(), payment=(), usb=()" },
					{ key: "Cross-Origin-Resource-Policy", value: "same-origin" },
					{ key: "X-DNS-Prefetch-Control", value: "off" },
				],
			},
		]
	},
}

export default nextConfig
