import type { MetadataRoute } from "next"

/** The console and the API hold nothing for a search engine. */
export default function robots(): MetadataRoute.Robots {
	return { rules: { userAgent: "*", allow: "/", disallow: ["/console", "/api/", "/v1/", "/v1beta/"] } }
}
