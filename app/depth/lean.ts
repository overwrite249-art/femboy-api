/**
 * How the phone is being held, as a stand-in for the pointer: -1 to 1 across
 * and up. It measures against how the phone has been held lately, so there is
 * no "correct" way to hold it, and lying on the sofa works.
 *
 * Only where the browser offers this without asking. A permission prompt for
 * decoration would be rude.
 */
export type Lean = { x: number; y: number }

type Asking = { requestPermission?: unknown }

export function watchLean(active: () => boolean, moved: () => void, signal: AbortSignal): Lean {
	const lean: Lean = { x: 0, y: 0 }
	if (typeof DeviceOrientationEvent === "undefined" || (DeviceOrientationEvent as unknown as Asking).requestPermission) return lean
	if (!window.matchMedia("(hover: none)").matches) return lean
	let restX: number | null = null, restY = 0
	window.addEventListener("deviceorientation", (event) => {
		if (event.gamma === null || event.beta === null || !active()) return
		const turned = screen.orientation?.angle ?? 0
		const [across, up] = turned === 90 ? [event.beta, -event.gamma] : turned === 270 ? [-event.beta, event.gamma] : [event.gamma, event.beta]
		if (restX === null) {
			restX = across
			restY = up
		}
		// Past upright the sensor flips sign; a jump like that is not a movement.
		if (Math.abs(across - restX) > 60 || Math.abs(up - restY) > 60) {
			restX = across
			restY = up
		}
		restX += (across - restX) * 0.012
		restY += (up - restY) * 0.012
		const x = Math.max(-1, Math.min(1, (across - restX) / 16)), y = Math.max(-1, Math.min(1, (restY - up) / 16))
		if (Math.abs(x - lean.x) + Math.abs(y - lean.y) < 0.02) return
		lean.x = x
		lean.y = y
		moved()
	}, { signal, passive: true })
	return lean
}
