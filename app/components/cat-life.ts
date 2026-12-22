/**
 * One timer for every cat on the page.
 *
 * A cat registers its element and the gestures it knows. Every few seconds
 * the timer picks one cat that is actually on screen and sets
 * `data-act="<gesture>"` on it; cats.css plays that gesture once. "hop" is
 * sent as an event instead, because where to land depends on the layout.
 *
 * With nobody on screen, a hidden tab, reduced motion or light effects the
 * timer is not running at all, so there is no work to schedule.
 */

const GESTURE_MS: Record<string, number> = {
	blink: 260,
	ear: 520,
	look: 1900,
	tail: 1500,
	tilt: 1700,
	breathe: 2600,
	dream: 3000,
	peek: 5200,
}

type Member = { gestures: string[]; visible: boolean; busyUntil: number }

const members = new Map<Element, Member>()
let timer: ReturnType<typeof setTimeout> | null = null
let observer: IntersectionObserver | null = null
let listening = false

export function catsMayMove(): boolean {
	const root = document.documentElement.dataset
	return (
		root.cats !== "calm" &&
		root.cats !== "off" &&
		root.motion !== "reduced" &&
		root.lite !== "on" &&
		!window.matchMedia("(prefers-reduced-motion: reduce)").matches
	)
}

function pick<T>(items: T[]): T | undefined {
	return items[Math.floor(Math.random() * items.length)]
}

function tick() {
	timer = null
	const now = performance.now()
	const free = [...members].filter(([, member]) => member.visible && member.busyUntil <= now)
	const chosen = pick(free)
	if (chosen && catsMayMove()) {
		const [element, member] = chosen
		const gesture = pick(member.gestures) ?? "blink"
		if (gesture === "hop") {
			member.busyUntil = now + 900
			element.dispatchEvent(new Event("cat:hop"))
		} else {
			const length = GESTURE_MS[gesture] ?? 1000
			member.busyUntil = now + length
			element.setAttribute("data-act", gesture)
			setTimeout(() => {
				if (element.getAttribute("data-act") === gesture) element.removeAttribute("data-act")
			}, length)
		}
	}
	schedule()
}

function schedule() {
	if (timer || document.hidden) return
	let awake = 0
	for (const member of members.values()) if (member.visible) awake += 1
	if (!awake) return
	// More cats means more often, but never a crowd all moving at once.
	timer = setTimeout(tick, (900 + Math.random() * 1700) / Math.min(awake, 2))
}

function onVisibility() {
	if (document.hidden && timer) {
		clearTimeout(timer)
		timer = null
	}
	schedule()
}

export function enlistCat(element: Element, gestures: string[]): () => void {
	if (!observer) {
		observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				const member = members.get(entry.target)
				if (member) member.visible = entry.isIntersecting
			}
			schedule()
		})
	}
	if (!listening) {
		listening = true
		document.addEventListener("visibilitychange", onVisibility)
	}
	members.set(element, { gestures, visible: false, busyUntil: 0 })
	observer.observe(element)
	return () => {
		members.delete(element)
		observer?.unobserve(element)
		if (!members.size && timer) {
			clearTimeout(timer)
			timer = null
		}
	}
}
