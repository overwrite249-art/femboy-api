/**
 * One WebGL context for every 3D picture on the page.
 *
 * Browsers only allow a handful of contexts, so each picture is an ordinary
 * 2D canvas in the normal page flow (it scrolls with the text, no jitter) and
 * the shared renderer draws into it when, and only when, that picture is on
 * screen and something in it moved. An idle page costs no frames.
 *
 * If the browser has no WebGL 2, only has a software renderer, or loses the
 * context, the stage says so and the flat drawings underneath simply stay.
 */

import { castOnto, clamp, multiply, windowProjection } from "./math.ts"
import type { Mat4 } from "./math.ts"
import type { ClayMesh } from "./clay.ts"
import type { Cushion } from "./inflate.ts"
import {
	BLUR_FRAGMENT, CLAY_FRAGMENT, CLAY_SHADOW, CLAY_VERTEX, CUSHION_FRAGMENT, CUSHION_SHADOW, CUSHION_VERTEX, SCREEN_VERTEX, WALL_FRAGMENT,
} from "./shaders.ts"

export type Rgb = readonly [number, number, number]

/** "#rrggbb" to the linear light values the shaders work in. */
export function rgb(hex: string): Rgb {
	const value = Number.parseInt(hex.slice(1), 16)
	const channel = (shift: number) => {
		const c = ((value >> shift) & 255) / 255
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
	}
	return [channel(16), channel(8), channel(0)]
}

const INK = rgb("#2a2550")
const WHITE: Rgb = [1, 1, 1]
const EYE_DISTANCE = 1500

type Program = { id: WebGLProgram; at: (name: string) => WebGLUniformLocation | null }
type Mesh = { array: WebGLVertexArrayObject; buffers: WebGLBuffer[]; count: number }

export type CushionModel = { mesh: Mesh; art: WebGLTexture; field: WebGLTexture; width: number; height: number; cushion: Cushion }
export type ClayModel = { mesh: Mesh }

export type CushionLook = {
	width: number
	height: number
	/** Where the model matrix holds on to the picture, in picture units. */
	pivot?: readonly [number, number]
	/** Thickness: 1 is as round as the outline allows. */
	puff: number
	/** 0 flat, 1 full, above 1 for a bounce. */
	air?: number
	/** 0 shows the drawing exactly as it is, 1 fully lit. */
	lit?: number
	grey?: number
	gloss?: number
	sheen?: number
	glow?: number
	fade?: number
	/** Stitch width in pixels, first row it applies to, depth, shading. */
	knit?: readonly [number, number, number, number]
	tint?: Rgb
	/** Sideways and towards-you drag of the hem, and twist. */
	bend?: readonly [number, number, number]
}

export type ClayLook = {
	color: Rgb
	part?: 0 | 1 | 2 | 3 | 4
	belly?: Rgb
	mark?: Rgb
	ear?: Rgb
	/** stripes, patches, mask, tail length. */
	coat?: readonly [number, number, number, number]
	face?: readonly [number, number, number, number]
	gloss?: number
	sheen?: number
	fade?: number
	/** Outline width in pixels, and how many pixels one model unit is. */
	ink?: number
	unit?: number
	wag?: readonly [number, number, number, number]
}

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string): Program {
	const id = gl.createProgram()
	for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
		const shader = gl.createShader(kind)
		if (!shader) throw new Error("no shader")
		gl.shaderSource(shader, source)
		gl.compileShader(shader)
		gl.attachShader(id, shader)
	}
	gl.linkProgram(id)
	const cache = new Map<string, WebGLUniformLocation | null>()
	return {
		id,
		at(name) {
			if (!cache.has(name)) cache.set(name, gl.getUniformLocation(id, name))
			return cache.get(name) ?? null
		},
	}
}

export class Painter {
	readonly gl: WebGL2RenderingContext
	private programs = new Map<string, Program>()
	private shading: "shadow" | "main" = "main"
	private view: Mat4 = new Float32Array(16)
	private eye: [number, number] = [0, 0]
	private light: [number, number, number] = [-0.42, 0.6, 0.68]
	private current: Program | null = null
	private quad: Mesh
	private soft: Array<{ texture: WebGLTexture; frame: WebGLFramebuffer }> = []
	private softWidth = 0
	private softHeight = 0

	constructor(gl: WebGL2RenderingContext) {
		this.gl = gl
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
		gl.enable(gl.BLEND)
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
		this.quad = this.mesh(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), new Uint32Array([0, 1, 2, 2, 1, 3]), [2])
	}

	get casting(): boolean {
		return this.shading === "shadow"
	}

	private program(name: string, vertex: string, fragment: string): Program {
		let program = this.programs.get(name)
		if (!program) {
			program = compile(this.gl, vertex, fragment)
			this.programs.set(name, program)
		}
		return program
	}

	/** Compiles everything up front, so the first frame does not stall. */
	warm(): void {
		this.program("cushion", CUSHION_VERTEX, CUSHION_FRAGMENT)
		this.program("cushion-shadow", CUSHION_VERTEX, CUSHION_SHADOW)
		this.program("clay", CLAY_VERTEX, CLAY_FRAGMENT)
		this.program("clay-shadow", CLAY_VERTEX, CLAY_SHADOW)
		this.program("blur", SCREEN_VERTEX, BLUR_FRAGMENT)
		this.program("wall", SCREEN_VERTEX, WALL_FRAGMENT)
	}

	/** True once every program linked. Reading this too early would block. */
	healthy(): boolean {
		for (const program of this.programs.values()) {
			if (!this.gl.getProgramParameter(program.id, this.gl.LINK_STATUS)) {
				if (process.env.NODE_ENV !== "production") {
					for (const shader of this.gl.getAttachedShaders(program.id) ?? []) console.error(this.gl.getShaderInfoLog(shader))
				}
				return false
			}
		}
		return true
	}

	private use(program: Program): (name: string) => WebGLUniformLocation | null {
		if (this.current !== program) {
			this.gl.useProgram(program.id)
			this.current = program
		}
		return program.at
	}

	private mesh(vertices: Float32Array, index: Uint32Array, sizes: number[]): Mesh {
		const gl = this.gl
		const array = gl.createVertexArray(), vertexBuffer = gl.createBuffer(), indexBuffer = gl.createBuffer()
		gl.bindVertexArray(array)
		gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
		gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
		const stride = sizes.reduce((sum, size) => sum + size, 0) * 4
		let offset = 0
		sizes.forEach((size, slot) => {
			gl.enableVertexAttribArray(slot)
			gl.vertexAttribPointer(slot, size, gl.FLOAT, false, stride, offset)
			offset += size * 4
		})
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW)
		gl.bindVertexArray(null)
		return { array, buffers: [vertexBuffer, indexBuffer], count: index.length }
	}

	private texture(filter: number, clampEdge = true): WebGLTexture {
		const gl = this.gl
		const texture = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, texture)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
		if (clampEdge) {
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
		}
		return texture
	}

	cushion(picture: TexImageSource, width: number, height: number, cushion: Cushion): CushionModel {
		const gl = this.gl
		const art = this.texture(gl.LINEAR_MIPMAP_LINEAR)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture)
		gl.generateMipmap(gl.TEXTURE_2D)
		const field = this.texture(gl.LINEAR)
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, cushion.fieldWidth, cushion.fieldHeight, 0, gl.RGBA, gl.FLOAT, cushion.field)
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
		return { mesh: this.mesh(cushion.vertices, cushion.index, [3]), art, field, width, height, cushion }
	}

	clay(source: ClayMesh): ClayModel {
		return { mesh: this.mesh(source.vertices, source.index, [3, 3, 1]) }
	}

	drop(model: CushionModel | ClayModel): void {
		const gl = this.gl
		gl.deleteVertexArray(model.mesh.array)
		for (const buffer of model.mesh.buffers) gl.deleteBuffer(buffer)
		if ("art" in model) {
			gl.deleteTexture(model.art)
			gl.deleteTexture(model.field)
		}
	}

	/* ---------------------------------------------------------------- frame */

	aim(width: number, height: number, eye: readonly [number, number], light: readonly [number, number, number]): Mat4 {
		this.eye = [eye[0], eye[1]]
		const length = Math.hypot(light[0], light[1], light[2])
		this.light = [light[0] / length, light[1] / length, light[2] / length]
		return windowProjection(width, height, eye[0], eye[1], EYE_DISTANCE)
	}

	private shared(at: (name: string) => WebGLUniformLocation | null, model: Mat4): void {
		const gl = this.gl
		gl.uniformMatrix4fv(at("uModel"), false, model)
		gl.uniformMatrix4fv(at("uView"), false, this.view)
		gl.uniform3fv(at("uLight"), this.light)
		gl.uniform2fv(at("uEye"), this.eye)
		gl.uniform1f(at("uEyeZ"), EYE_DISTANCE)
	}

	drawCushion(model: CushionModel, matrix: Mat4, look: CushionLook): void {
		const gl = this.gl
		const program = this.casting
			? this.program("cushion-shadow", CUSHION_VERTEX, CUSHION_SHADOW)
			: this.program("cushion", CUSHION_VERTEX, CUSHION_FRAGMENT)
		const at = this.use(program)
		this.shared(at, matrix)
		gl.uniform2f(at("uSize"), look.width, look.height)
		gl.uniform2f(at("uPivot"), look.pivot?.[0] ?? 0.5, look.pivot?.[1] ?? 0.5)
		gl.uniform1f(at("uPuff"), look.puff)
		gl.uniform1f(at("uAir"), look.air ?? 1)
		gl.uniform1f(at("uLit"), look.lit ?? 1)
		gl.uniform1f(at("uGrey"), look.grey ?? 0)
		gl.uniform1f(at("uGloss"), look.gloss ?? 0)
		gl.uniform1f(at("uSheen"), look.sheen ?? 0.3)
		gl.uniform1f(at("uGlow"), look.glow ?? 0)
		gl.uniform1f(at("uFade"), look.fade ?? 1)
		gl.uniform4fv(at("uKnit"), look.knit ?? [0, 0, 0, 0])
		gl.uniform3fv(at("uTint"), look.tint ?? WHITE)
		gl.uniform3fv(at("uBend"), look.bend ?? [0, 0, 0])
		gl.activeTexture(gl.TEXTURE0)
		gl.bindTexture(gl.TEXTURE_2D, model.art)
		gl.activeTexture(gl.TEXTURE1)
		gl.bindTexture(gl.TEXTURE_2D, model.field)
		gl.uniform1i(at("uArt"), 0)
		gl.uniform1i(at("uField"), 1)
		gl.bindVertexArray(model.mesh.array)
		// The far side first, so the soft edges of the near side blend over it.
		// Only where it turns towards us: the rest is behind the near side, and
		// painting it anyway used to double the work.
		const near = matrix[10] >= 0 ? 1 : -1
		for (const side of this.casting ? [1] : [-near, near]) {
			if (!this.casting && side !== near) {
				gl.enable(gl.CULL_FACE)
				gl.cullFace(side > 0 ? gl.BACK : gl.FRONT)
			}
			gl.uniform1f(at("uSide"), side)
			gl.drawElements(gl.TRIANGLES, model.mesh.count, gl.UNSIGNED_INT, 0)
			gl.disable(gl.CULL_FACE)
		}
	}

	drawClay(model: ClayModel, matrix: Mat4, look: ClayLook): void {
		const gl = this.gl
		const program = this.casting ? this.program("clay-shadow", CLAY_VERTEX, CLAY_SHADOW) : this.program("clay", CLAY_VERTEX, CLAY_FRAGMENT)
		const at = this.use(program)
		this.shared(at, matrix)
		gl.uniform1f(at("uUnit"), look.unit ?? 1)
		gl.uniform4fv(at("uWag"), look.wag ?? [0, 0, 0, 0])
		gl.uniform1f(at("uFade"), look.fade ?? 1)
		gl.uniform1f(at("uInk"), 0)
		gl.bindVertexArray(model.mesh.array)
		if (this.casting) {
			gl.drawElements(gl.TRIANGLES, model.mesh.count, gl.UNSIGNED_INT, 0)
			return
		}
		gl.uniform3fv(at("uFur"), look.color)
		gl.uniform3fv(at("uBelly"), look.belly ?? look.color)
		gl.uniform3fv(at("uMark"), look.mark ?? look.color)
		gl.uniform3fv(at("uEar"), look.ear ?? look.color)
		gl.uniform3fv(at("uInkColor"), INK)
		gl.uniform4fv(at("uCoat"), look.coat ?? [0, 0, 0, 0])
		gl.uniform4fv(at("uFace"), look.face ?? [0, 0, 1, 0])
		gl.uniform1i(at("uPart"), look.part ?? 0)
		gl.uniform1f(at("uGloss"), look.gloss ?? 0)
		gl.uniform1f(at("uSheen"), look.sheen ?? 0.3)
		gl.uniform1f(at("uAlpha"), 1)
		gl.enable(gl.CULL_FACE)
		if (look.ink) {
			// The same outline the drawings have: the model again, a little
			// bigger, inside out, in ink.
			gl.cullFace(gl.FRONT)
			gl.uniform1f(at("uInk"), look.ink)
			gl.drawElements(gl.TRIANGLES, model.mesh.count, gl.UNSIGNED_INT, 0)
			gl.uniform1f(at("uInk"), 0)
		}
		gl.cullFace(gl.BACK)
		gl.drawElements(gl.TRIANGLES, model.mesh.count, gl.UNSIGNED_INT, 0)
		gl.disable(gl.CULL_FACE)
	}

	private softTargets(width: number, height: number): void {
		if (this.softWidth >= width && this.softHeight >= height && this.soft.length) return
		const gl = this.gl
		this.softWidth = Math.max(this.softWidth, width)
		this.softHeight = Math.max(this.softHeight, height)
		for (const target of this.soft) {
			gl.deleteTexture(target.texture)
			gl.deleteFramebuffer(target.frame)
		}
		this.soft = [0, 1].map(() => {
			const texture = this.texture(gl.LINEAR)
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.softWidth, this.softHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
			const frame = gl.createFramebuffer()
			gl.bindFramebuffer(gl.FRAMEBUFFER, frame)
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
			return { texture, frame }
		})
	}

	/** Draws one view: its shadow on the wall behind it, then the things themselves. */
	render(
		pixelWidth: number, pixelHeight: number, projection: Mat4, scene: (painter: Painter) => void, wall: Wall | null, bufferHeight: number,
		/** First row and number of rows that are on screen; the others are left out. */
		band: readonly [number, number] = [0, pixelHeight],
		/** The shadow this view cast last time is still good enough. */
		sameShadow = false,
	): void {
		const gl = this.gl
		gl.activeTexture(gl.TEXTURE0)
		if (wall && !sameShadow) {
			const width = Math.max(1, Math.ceil(pixelWidth / 4)), height = Math.max(1, Math.ceil(pixelHeight / 4))
			this.softTargets(width, height)
			gl.disable(gl.DEPTH_TEST)
			// Both, and all of them: the blur reads a little past this view's part,
			// where a bigger view may have left its own shadow.
			gl.clearColor(0, 0, 0, 0)
			for (const target of [this.soft[1], this.soft[0]]) {
				gl.bindFramebuffer(gl.FRAMEBUFFER, target.frame)
				gl.clear(gl.COLOR_BUFFER_BIT)
			}
			gl.viewport(0, 0, width, height)
			this.shading = "shadow"
			this.view = multiply(projection, castOnto(wall.z, this.light))
			gl.enable(gl.SCISSOR_TEST)
			gl.scissor(0, 0, width, height)
			scene(this)
			this.shading = "main"
			const blur = this.use(this.program("blur", SCREEN_VERTEX, BLUR_FRAGMENT))
			gl.bindVertexArray(this.quad.array)
			gl.activeTexture(gl.TEXTURE0)
			gl.disable(gl.BLEND)
			gl.uniform2f(blur("uCrop"), width / this.softWidth, height / this.softHeight)
			gl.uniform1i(blur("uSource"), 0)
			for (let pass = 0; pass < 4; pass += 1) {
				const from = this.soft[pass % 2], to = this.soft[(pass + 1) % 2]
				const reach = (wall.blur * (pass < 2 ? 0.55 : 1) * pixelWidth) / wall.width / 4 / 3
				gl.bindFramebuffer(gl.FRAMEBUFFER, to.frame)
				gl.bindTexture(gl.TEXTURE_2D, from.texture)
				gl.uniform2f(blur("uStep"), pass % 2 ? 0 : reach / this.softWidth, pass % 2 ? reach / this.softHeight : 0)
				gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0)
			}
			gl.disable(gl.SCISSOR_TEST)
			gl.enable(gl.BLEND)
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null)
		// Top left of the buffer, where the copy to the page starts reading.
		gl.viewport(0, bufferHeight - pixelHeight, pixelWidth, pixelHeight)
		gl.enable(gl.SCISSOR_TEST)
		gl.scissor(0, bufferHeight - band[0] - band[1], pixelWidth, band[1])
		gl.depthMask(true)
		gl.clearColor(0, 0, 0, 0)
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
		if (wall) {
			const at = this.use(this.program("wall", SCREEN_VERTEX, WALL_FRAGMENT))
			gl.disable(gl.DEPTH_TEST)
			gl.activeTexture(gl.TEXTURE0)
			gl.bindTexture(gl.TEXTURE_2D, this.soft[0].texture)
			gl.bindVertexArray(this.quad.array)
			gl.uniform1i(at("uSource"), 0)
			gl.uniform2f(at("uCrop"), Math.ceil(pixelWidth / 4) / this.softWidth, Math.ceil(pixelHeight / 4) / this.softHeight)
			gl.uniform4f(at("uShade"), wall.color[0], wall.color[1], wall.color[2], wall.strength)
			gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0)
		}
		gl.enable(gl.DEPTH_TEST)
		gl.depthFunc(gl.LEQUAL)
		this.view = projection
		scene(this)
		gl.disable(gl.SCISSOR_TEST)
		gl.bindVertexArray(null)
	}
}

export type Wall = {
	/** How far behind the page plane the wall is. Negative. */
	z: number
	/** Softness in CSS pixels. */
	blur: number
	/** Shadow colour, 0 to 1 per channel as shown on screen. */
	color: Rgb
	strength: number
	/** Width of the view in CSS pixels; filled in by the stage. */
	width: number
}

export type Scene = {
	/** Moves things on. Returns whether another frame is wanted after this one. */
	step(dt: number, now: number): boolean
	draw(painter: Painter): void
	/** Size changed (also called once before the first frame). */
	resize?(width: number, height: number): void
	eye?: [number, number]
	light?: [number, number, number]
	wall?: Omit<Wall, "width">
	/** Only breathing and swaying: half the frames look just the same. */
	calm?: boolean
	/** Skipping ahead: leave the HTML alone until it is over. */
	quick?: boolean
	/** First frame is on screen. */
	shown?(): void
}

export class View {
	readonly canvas: HTMLCanvasElement
	readonly scene: Scene
	readonly stage: Stage
	readonly context: CanvasRenderingContext2D
	visible = false
	awake = true
	fresh = true
	width = 0
	height = 0
	last = 0
	/** Posed: how long to leave it before drawing it again. */
	rest = 0
	/** Frames drawn, for things that need not happen on every one. */
	count = 0

	constructor(stage: Stage, canvas: HTMLCanvasElement, scene: Scene) {
		const context = canvas.getContext("2d")
		if (!context) throw new Error("no 2d canvas")
		this.stage = stage
		this.canvas = canvas
		this.scene = scene
		this.context = context
	}

	/** Something changed: draw again (and keep going while `step` says so). */
	wake(): void {
		this.awake = true
		this.stage.schedule()
	}
}

const PIXEL_BUDGET = 2_000_000
/** Rows drawn above and below the screen, in CSS pixels, so scrolling has some in hand. */
const SPARE = 140

export class Stage {
	readonly painter: Painter
	private readonly buffer: HTMLCanvasElement
	private readonly views = new Set<View>()
	private frame = 0
	private readonly seen: IntersectionObserver
	private readonly sized: ResizeObserver
	private ratioCap: number
	private gaps: number[] = []
	private previous = 0
	private readonly onLost: () => void
	private measure = true
	/** Never give the page back to the flat drawings. */
	private readonly insist: boolean
	/**
	 * This device cannot move the scenes at any size. It still gets them, as a
	 * picture of how they come to rest, drawn again when something changes.
	 */
	posed = false
	/** Whose shadow is in the shared shadow buffer. */
	private shadowOf: View | null = null
	private readonly fullRatio: number
	/** Typical frame time before the last cut in sharpness, while judging it. */
	private slowest = 0
	private readonly wakeUp = () => {
		if (!document.hidden) {
			this.previous = 0
			this.schedule()
		}
	}

	constructor(gl: WebGL2RenderingContext, buffer: HTMLCanvasElement, insist: boolean, onLost: () => void) {
		this.painter = new Painter(gl)
		this.painter.warm()
		this.buffer = buffer
		this.insist = insist
		this.onLost = onLost
		this.fullRatio = this.ratioCap = 1.75
		this.seen = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				for (const view of this.views) {
					if (view.canvas !== entry.target) continue
					view.visible = entry.isIntersecting
					if (view.visible) view.awake = true
				}
			}
			this.schedule()
		}, { rootMargin: "80px" })
		this.sized = new ResizeObserver(() => {
			for (const view of this.views) {
				if (view.canvas.offsetWidth === view.width && view.canvas.offsetHeight === view.height) continue
				view.width = 0
				view.awake = true
			}
			this.schedule()
		})
		document.addEventListener("visibilitychange", this.wakeUp)
		buffer.addEventListener("webglcontextlost", (event) => {
			event.preventDefault()
			this.stop()
			onLost()
		})
	}

	add(canvas: HTMLCanvasElement, scene: Scene): View {
		const view = new View(this, canvas, scene)
		this.views.add(view)
		this.seen.observe(canvas)
		this.sized.observe(canvas)
		return view
	}

	remove(view: View): void {
		this.views.delete(view)
		this.seen.unobserve(view.canvas)
		this.sized.unobserve(view.canvas)
		view.context.clearRect(0, 0, view.canvas.width, view.canvas.height)
	}

	get empty(): boolean {
		return this.views.size === 0
	}

	schedule(): void {
		if (this.frame || document.hidden) return
		for (const view of this.views) {
			if (view.visible && view.awake) {
				this.frame = requestAnimationFrame(this.tick)
				return
			}
		}
		this.previous = 0
	}

	stop(): void {
		cancelAnimationFrame(this.frame)
		this.frame = 0
		this.seen.disconnect()
		this.sized.disconnect()
		document.removeEventListener("visibilitychange", this.wakeUp)
		this.views.clear()
	}

	/**
	 * Watches the real frame rate. Too slow at full sharpness means softer
	 * pixels; too slow even then means this device is better off without
	 * movement, or without the scenes if nobody asked for them. If softer
	 * pixels change nothing, the pixels were not the problem (a phone saving its
	 * battery draws 30 frames a second whatever the page does), so they come back.
	 */
	private pace(now: number): boolean {
		if (!this.measure) return true
		if (this.previous && now - this.previous < 1500) this.gaps.push(now - this.previous)
		this.previous = now
		// A device that needs a fifth of a second per frame is known soon enough.
		const enough = this.gaps.length >= 50 || (this.gaps.length >= 8 && this.gaps.reduce((sum, gap) => sum + gap, 0) > 1600)
		if (!enough) return true
		const typical = this.gaps.sort((a, b) => a - b)[Math.floor(this.gaps.length * 0.6)]
		this.gaps = []
		if (typical > 170) return this.giveUp()
		if (this.slowest && typical > this.slowest * 0.88) {
			this.sharpness(this.fullRatio)
			this.measure = false
			return typical < 45 || this.giveUp()
		}
		this.slowest = 0
		if (typical < 26) return true
		if (this.ratioCap <= 0.8) return typical < 45 || this.giveUp()
		this.slowest = typical
		this.sharpness(Math.max(0.75, this.ratioCap * 0.72))
		return true
	}

	/** Returns whether to carry on, standing still. */
	private giveUp(): boolean {
		if (!this.insist) return false
		this.posed = true
		this.measure = false
		// One picture now and then may as well be a sharp one.
		this.sharpness(Math.min(1.25, this.fullRatio))
		return true
	}

	private sharpness(ratio: number): void {
		this.ratioCap = ratio
		for (const view of this.views) {
			view.width = 0
			view.awake = true
		}
	}

	private readonly tick = (now: number) => {
		this.frame = 0
		if (!this.pace(now)) {
			this.stop()
			this.onLost()
			return
		}
		for (const view of [...this.views]) {
			if (!view.visible || !view.awake) continue
			if (!view.width) this.fit(view)
			if (!view.width) {
				view.awake = false
				continue
			}
			if (this.posed) {
				if (view.last && now - view.last < view.rest) continue
				// Straight to where the movement ends.
				view.scene.quick = true
				for (let i = 0; i < 300 && view.scene.step(1 / 25, now / 1000); i += 1);
				view.scene.quick = false
				view.scene.step(1 / 60, now / 1000)
				view.awake = false
			} else {
				if (view.scene.calm && view.last && now - view.last < 30) continue
				const dt = view.last && now - view.last < 200 ? (now - view.last) / 1000 : 1 / 60
				view.awake = view.scene.step(dt, now / 1000)
			}
			view.last = now
			const began = performance.now()
			this.paint(view)
			if (this.posed) view.rest = Math.max(400, (performance.now() - began) * 6)
			if (view.fresh) {
				view.fresh = false
				if (!this.painter.healthy() || this.painter.gl.getError()) {
					this.stop()
					this.onLost()
					return
				}
				view.scene.shown?.()
			}
		}
		this.schedule()
	}

	private fit(view: View): void {
		// Layout sizes on purpose: the text size preference zooms the page, and
		// the scenes measure the HTML around them in the same unzoomed pixels.
		const width = view.canvas.offsetWidth, height = view.canvas.offsetHeight
		if (!width || !height) return
		const ratio = clamp(Math.min(window.devicePixelRatio || 1, this.ratioCap, Math.sqrt(PIXEL_BUDGET / (width * height))), 0.5, 3)
		view.width = width
		view.height = height
		view.canvas.width = Math.round(width * ratio)
		view.canvas.height = Math.round(height * ratio)
		if (this.buffer.width < view.canvas.width) this.buffer.width = view.canvas.width
		if (this.buffer.height < view.canvas.height) this.buffer.height = view.canvas.height
		if (this.shadowOf === view) this.shadowOf = null
		view.scene.resize?.(width, height)
	}

	private paint(view: View): void {
		const { scene, canvas, context } = view
		const projection = this.painter.aim(view.width, view.height, scene.eye ?? [0, 0], scene.light ?? [-0.42, 0.6, 0.68])
		// While it moves, only the part on screen is drawn. The first and the last
		// frame are whole, so whatever is scrolled to later is there already.
		let from = 0, rows = canvas.height
		if (view.awake && !view.fresh) {
			const box = canvas.getBoundingClientRect(), scale = canvas.height / (box.height || 1)
			from = clamp(Math.floor((-box.top - SPARE) * scale), 0, canvas.height - 1)
			rows = clamp(Math.ceil((window.innerHeight - box.top + SPARE) * scale), from + 1, canvas.height) - from
		}
		// Things that only sway cast much the same shadow twice.
		const sameShadow = Boolean(scene.calm) && view.awake && this.shadowOf === view && view.count % 3 !== 0
		view.count += 1
		if (scene.wall) this.shadowOf = view
		this.painter.render(
			canvas.width, canvas.height, projection, (painter) => scene.draw(painter),
			scene.wall ? { ...scene.wall, width: view.width } : null, this.buffer.height, [from, rows], sameShadow,
		)
		context.globalCompositeOperation = "source-over"
		context.clearRect(0, from, canvas.width, rows)
		context.drawImage(this.buffer, 0, from, canvas.width, rows, 0, from, canvas.width, rows)
	}
}

let shared: Stage | null = null
/** "slow" can still be overruled by asking for full effects. */
let refused: "" | "slow" | "broken" = ""
const farewells = new Set<() => void>()

/**
 * The stage for this page, or null where 3D is not worth having. `insist`
 * skips the "is this a real GPU" question for people who chose full effects.
 */
export function openStage(insist: boolean, onGone: () => void): Stage | null {
	if (refused === "broken" || (refused && !insist)) return null
	if (!shared) {
		const buffer = document.createElement("canvas")
		const gl = buffer.getContext("webgl2", {
			alpha: true,
			antialias: true,
			premultipliedAlpha: true,
			failIfMajorPerformanceCaveat: !insist,
		})
		if (!gl) {
			refused = insist ? "broken" : "slow"
			return null
		}
		shared = new Stage(gl, buffer, insist, () => {
			refused = "slow"
			shared = null
			for (const goodbye of [...farewells]) goodbye()
			farewells.clear()
		})
	}
	farewells.add(onGone)
	return shared
}

export function leaveStage(onGone: () => void): void {
	farewells.delete(onGone)
}
