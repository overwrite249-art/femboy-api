/**
 * Long calculations in small bites.
 *
 * Building a model takes tens of milliseconds, several times that on a cheap
 * phone, and a page that is calculating does not scroll. So the builders are
 * generators that offer a break after every row or slab, and `unhurried`
 * hands the browser its turn whenever a few milliseconds have gone by.
 */

/** Runs to the end at once. */
export function finish<T>(work: Generator<void, T>): T {
	for (;;) {
		const step = work.next()
		if (step.done) return step.value
	}
}

type Yielding = { scheduler?: { yield?: () => Promise<void> } }

function breathe(): Promise<void> {
	const { scheduler } = globalThis as Yielding
	if (scheduler?.yield) return scheduler.yield()
	return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Runs to the end without ever keeping the page busy for long. */
export async function unhurried<T>(work: Generator<void, T>, bite = 6): Promise<T> {
	let started = performance.now()
	for (;;) {
		const step = work.next()
		if (step.done) return step.value
		if (performance.now() - started < bite) continue
		await breathe()
		started = performance.now()
	}
}
