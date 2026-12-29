/**
 * Draws the picture for link previews again, after a change to the models or
 * to scene.ts. Needs nothing but Node and a browser:
 *
 *   node scripts/share-card/serve.ts          # then open http://127.0.0.1:4600
 *
 * Save the picture it shows as public/images/share.jpg. Another word for the
 * balloon letters goes in the address: http://127.0.0.1:4600/?word=hello
 */

import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import * as nodeModule from "node:module"
import { extname, join, normalize } from "node:path"

const PORT = Number(process.env.PORT ?? "4600")
const ROOT = join(import.meta.dirname, "../..")
// Newer than the Node types this project builds with.
const { stripTypeScriptTypes } = nodeModule as unknown as { stripTypeScriptTypes: (source: string) => string }

const TYPES: Record<string, string> = { ".webp": "image/webp", ".woff2": "font/woff2" }
const PAGE = `<!doctype html><title>share.jpg</title>
<style>@font-face{font-family:"Young Serif";src:url(/fonts/young-serif-400-latin.woff2)}body{margin:0}</style>
<script>globalThis.process = { env: { NODE_ENV: "development" } }</script>
<script type="module">
import { drawShareCard } from "/scripts/share-card/scene.ts"
const card = await drawShareCard(new URLSearchParams(location.search).get("word") || "femboy")
const picture = new Image()
picture.src = card.toDataURL("image/jpeg", 0.9)
document.body.append(picture)
</script>`

createServer((request, response) => {
	void (async () => {
		const path = normalize(new URL(request.url ?? "/", "http://localhost").pathname)
		try {
			if (path === "/") {
				response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE)
			} else if (/^\/(app\/depth|scripts\/share-card)\/[\w-]+\.ts$/.test(path)) {
				const source = await readFile(join(ROOT, path), "utf8")
				response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(stripTypeScriptTypes(source))
			} else if (/^\/(images|fonts)\/[\w-]+\.\w+$/.test(path)) {
				response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(await readFile(join(ROOT, "public", path)))
			} else response.writeHead(404).end()
		} catch {
			response.writeHead(404).end()
		}
	})()
}).listen(PORT, "127.0.0.1", () => console.log(`open http://127.0.0.1:${PORT} and save the picture as public/images/share.jpg`))
