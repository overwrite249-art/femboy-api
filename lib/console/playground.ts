/** Limit untrusted responses before rendering or copying them in the console. */
export const PLAYGROUND_RESPONSE_LIMIT = 1_048_576
export async function readBoundedResponse(
	response: Response,
	maxBytes = PLAYGROUND_RESPONSE_LIMIT,
): Promise<string> {
	if (!response.body) return ""
	const reader = response.body.getReader()
	const decoder = new TextDecoder()
	let length = 0
	let text = ""
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			length += value.byteLength
			if (length > maxBytes) {
				await reader.cancel()
				throw new Error(
					"Response exceeded the 1 MiB playground display limit. Use an SDK for larger responses.",
				)
			}
			text += decoder.decode(value, { stream: true })
		}
		return text + decoder.decode()
	} finally {
		reader.releaseLock()
	}
}
export function responseMessage(value: unknown): string {
	if (!value || typeof value !== "object") return ""
	const data = value as {
		choices?: { message?: { content?: unknown } }[]
		error?: { message?: unknown }
	}
	const message = data.choices?.[0]?.message?.content
	if (typeof message === "string") return message
	if (typeof data.error?.message === "string") return data.error.message
	return "This response has no text message. Open the JSON tab to inspect its structure."
}

export type ChatChunk = { text: string; tokens?: number }

/**
 * Reads an OpenAI-style event stream, calling back with each piece of text.
 * Bounded like the JSON path, tolerant of comments and keep-alives, and
 * strict about errors: an error event ends the read with its message.
 */
export async function readChatStream(
	response: Response,
	onChunk: (chunk: ChatChunk) => void,
	maxBytes = PLAYGROUND_RESPONSE_LIMIT,
): Promise<void> {
	if (!response.body) return
	const reader = response.body.getReader()
	const decoder = new TextDecoder()
	let length = 0
	let pending = ""
	function line(text: string): void {
		if (!text.startsWith("data:")) return
		const data = text.slice(5).trim()
		if (!data || data === "[DONE]") return
		let event: { choices?: { delta?: { content?: unknown } }[]; usage?: { total_tokens?: unknown } | null; error?: { message?: unknown } }
		try {
			event = JSON.parse(data)
		} catch {
			return
		}
		if (event.error) throw new Error(typeof event.error.message === "string" ? event.error.message : "The stream ended with an error.")
		const content = event.choices?.[0]?.delta?.content
		const tokens = event.usage?.total_tokens
		if (typeof content === "string" || typeof tokens === "number")
			onChunk({ text: typeof content === "string" ? content : "", ...(typeof tokens === "number" ? { tokens } : {}) })
	}
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			length += value.byteLength
			if (length > maxBytes) throw new Error("Response exceeded the 1 MiB playground display limit. Use an SDK for larger responses.")
			pending += decoder.decode(value, { stream: true })
			const lines = pending.split(/\r?\n/)
			pending = lines.pop() ?? ""
			for (const text of lines) line(text)
		}
		line(pending + decoder.decode())
	} catch (error) {
		await reader.cancel().catch(() => undefined)
		throw error
	} finally {
		reader.releaseLock()
	}
}
