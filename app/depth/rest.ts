/**
 * Swaying and breathing in spells. A scene that nobody touches slows down to
 * a stop, draws nothing for a while, and stirs again by itself now and then.
 */

/** Seconds of ordinary motion after somebody did something. */
const LIVELY = 9
/** Seconds a scene moves when it stirs by itself. */
const SPELL = 3.5

export class Rest {
	/** 1 in motion, 0 asleep; multiply ambient movement by it. */
	level = 1
	private quiet = 0
	private timer: ReturnType<typeof setTimeout> | null = null
	private readonly wake: () => void

	constructor(wake: () => void) {
		this.wake = wake
	}

	/** Somebody did something. */
	stir(): void {
		this.quiet = 0
	}

	/** Returns whether there is still something to draw. */
	step(dt: number): boolean {
		this.quiet += dt
		const goal = this.quiet < LIVELY ? 1 : 0
		this.level += (goal - this.level) * Math.min(1, dt * 2)
		if (goal || this.level > 0.03) return true
		this.timer ??= setTimeout(() => {
			this.timer = null
			this.quiet = Math.min(this.quiet, LIVELY - SPELL)
			this.wake()
		}, 5000 + Math.random() * 6000)
		return false
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = null
	}
}
