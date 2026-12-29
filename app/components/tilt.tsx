"use client"

/**
 * Cards that lean towards the pointer.
 *
 * One listener for the whole page instead of one per card: it finds the
 * nearest [data-tilt] under the pointer and writes two angles on it, and the
 * CSS does the rest (see "thickness" in app/globals.css). Touch screens, light
 * effects and reduced motion get the same cards, standing still.
 */

import { useEffect } from "react"

export function TiltField() {
	useEffect(() => {
		if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return
		const root = document.documentElement.dataset
		const quiet = window.matchMedia("(prefers-reduced-motion: reduce)")
		let card: HTMLElement | null = null
		let frame = 0
		let x = 0, y = 0

		function rest() {
			if (!card) return
			card.style.removeProperty("--tilt-x")
			card.style.removeProperty("--tilt-y")
			card.style.removeProperty("--shine-x")
			card.style.removeProperty("--shine-y")
			delete card.dataset.tilting
			card = null
		}
		function apply() {
			frame = 0
			if (!card) return
			// The box without its own tilt would need a layout read per frame; the
			// angles are small enough that the difference cannot be seen.
			const box = card.getBoundingClientRect()
			const across = Math.min(1, Math.max(0, (x - box.left) / box.width)), down = Math.min(1, Math.max(0, (y - box.top) / box.height))
			const strength = Number(card.dataset.tilt) || 7
			card.style.setProperty("--tilt-y", `${((across - 0.5) * 2 * strength).toFixed(2)}deg`)
			card.style.setProperty("--tilt-x", `${((0.5 - down) * 2 * strength).toFixed(2)}deg`)
			card.style.setProperty("--shine-x", `${(across * 100).toFixed(1)}%`)
			card.style.setProperty("--shine-y", `${(down * 100).toFixed(1)}%`)
		}
		function onMove(event: PointerEvent) {
			const next = root.lite === "on" || root.motion === "reduced" || quiet.matches || !(event.target instanceof Element)
				? null
				: event.target.closest<HTMLElement>("[data-tilt]")
			if (next !== card) {
				rest()
				card = next
				if (card) card.dataset.tilting = ""
			}
			x = event.clientX
			y = event.clientY
			if (card && !frame) frame = requestAnimationFrame(apply)
		}
		document.addEventListener("pointermove", onMove, { passive: true })
		document.documentElement.addEventListener("pointerleave", rest)
		return () => {
			document.removeEventListener("pointermove", onMove)
			document.documentElement.removeEventListener("pointerleave", rest)
			cancelAnimationFrame(frame)
			rest()
		}
	}, [])
	return null
}
