import { getStroke } from "perfect-freehand"

import type { Ctx2D, Rect } from "./types"

/**
 * Hand-drawn red-pen strokes. Each mark is a list of strokes; a stroke is the
 * path the pen tip takes, with a pressure per point. `perfect-freehand` turns
 * that into the outline of the ink, thick where the pen presses and thin where
 * it lifts, so a tick swells at its turn and tapers off at its tail.
 *
 * Every shape is jittered a little (size, angle, curve) so no two marks are
 * identical, but the jitter is seeded from the mark's box: rendering the same
 * marks again draws exactly the same strokes.
 */

/** x, y, pressure (0–1). */
export type PenPoint = [number, number, number]
export type Stroke = PenPoint[]

export type Random = () => number

/** A small deterministic random source (mulberry32). */
export function seeded(seed: number): Random {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function seedOf(box: Rect, salt = 0) {
  let h = 2166136261 ^ salt
  for (const v of [box.x1, box.y1, box.x2, box.y2]) h = Math.imul(h ^ Math.round(v), 16777619)
  return h >>> 0
}

/** A value in [-1, 1). */
const jitter = (rand: Random) => rand() * 2 - 1

type Vec = [number, number]

/** Points along a quadratic curve, with pressure going from `p0` to `p1` (or as `pressure(t)` says). */
function curve(a: Vec, control: Vec, b: Vec, pressure: (t: number) => number, n = 18): Stroke {
  const points: Stroke = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const u = 1 - t
    points.push([u * u * a[0] + 2 * u * t * control[0] + t * t * b[0], u * u * a[1] + 2 * u * t * control[1] + t * t * b[1], pressure(t)])
  }
  return points
}

/** The control point that bows the segment a→b sideways by `bow` (a share of its length; positive bows to the right of travel, y pointing down). */
function bowed(a: Vec, b: Vec, bow: number): Vec {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  return [(a[0] + b[0]) / 2 - dy * bow, (a[1] + b[1]) / 2 + dx * bow]
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t

export function bounds(strokes: readonly Stroke[]): Rect {
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const stroke of strokes)
    for (const [x, y] of stroke) {
      x1 = Math.min(x1, x)
      y1 = Math.min(y1, y)
      x2 = Math.max(x2, x)
      y2 = Math.max(y2, y)
    }
  return { x1, y1, x2, y2 }
}

/** Scales and moves strokes so their bounds get height `height` with the given left edge (or centre) and vertical centre. */
function fit(strokes: Stroke[], height: number, at: { left?: number; cx?: number; cy: number }): Stroke[] {
  const b = bounds(strokes)
  const k = height / Math.max(1e-6, b.y2 - b.y1)
  const w = (b.x2 - b.x1) * k
  const left = at.left ?? (at.cx ?? 0) - w / 2
  const top = at.cy - height / 2
  return strokes.map((s) => s.map(([x, y, p]): PenPoint => [left + (x - b.x1) * k, top + (y - b.y1) * k, p]))
}

/**
 * A tick: a short down-stroke into a long up-stroke flung to the upper right,
 * drawn without lifting the pen. Built at unit scale, then fitted.
 */
function tickShape(rand: Random): Stroke[] {
  const down = 1
  const up = down * (2.7 + jitter(rand) * 0.35)
  const downAngle = ((52 + jitter(rand) * 10) * Math.PI) / 180 // below horizontal
  const upAngle = ((57 + jitter(rand) * 8) * Math.PI) / 180 // above horizontal
  const start: Vec = [0, 0]
  const turn: Vec = [Math.cos(downAngle) * down, Math.sin(downAngle) * down]
  const end: Vec = [turn[0] + Math.cos(upAngle) * up, turn[1] - Math.sin(upAngle) * up]
  const first = curve(start, bowed(start, turn, -0.08 + jitter(rand) * 0.04), turn, (t) => lerp(0.45, 0.95, t), 8)
  // The up-stroke bows slightly down-right, like a flick of the wrist, and fades as the pen lifts.
  const second = curve(turn, bowed(turn, end, 0.07 + jitter(rand) * 0.03), end, (t) => lerp(0.95, 0.05, t ** 1.4), 22)
  return [[...first, ...second.slice(1)]]
}

export function tickStrokes(height: number, at: { left?: number; cx?: number; cy: number }, rand: Random): Stroke[] {
  return fit(tickShape(rand), height * (1 + jitter(rand) * 0.12), at)
}

/** A cross: two slightly curved strokes, the second a touch shorter and off-square. */
export function crossStrokes(size: number, left: number, cy: number, rand: Random): Stroke[] {
  const s = size * (1 + jitter(rand) * 0.1)
  const top = cy - s / 2
  const j = () => jitter(rand) * s * 0.08
  const a1: Vec = [left + j(), top + j()]
  const b1: Vec = [left + s + j(), top + s + j()]
  const a2: Vec = [left + s + j(), top + j()]
  const b2: Vec = [left + j(), top + s + j()]
  const press = (t: number) => (t < 0.25 ? lerp(0.5, 0.9, t / 0.25) : lerp(0.9, 0.25, (t - 0.25) / 0.75))
  return [curve(a1, bowed(a1, b1, 0.06 * jitter(rand)), b1, press), curve(a2, bowed(a2, b2, 0.06 * jitter(rand)), b2, press)]
}

/** An underline: one gently curving stroke, slightly sloped, pressed hardest early and lifting at the end. */
export function underlineStroke(x1: number, x2: number, y: number, rand: Random): Stroke[] {
  const len = x2 - x1
  const a: Vec = [x1 - len * 0.02 * rand(), y + jitter(rand) * len * 0.008]
  const b: Vec = [x2 + len * 0.03 * rand(), y + jitter(rand) * len * 0.015]
  const press = (t: number) => (t < 0.15 ? lerp(0.5, 0.85, t / 0.15) : lerp(0.85, 0.3, (t - 0.15) / 0.85))
  return [curve(a, bowed(a, b, -0.02 + jitter(rand) * 0.015), b, press, 28)]
}

/**
 * An oval round a word: one loop that starts near the upper left, goes round
 * once and overshoots its start a little, with a slight wobble in its radius.
 */
export function ovalStroke(cx: number, cy: number, rx: number, ry: number, rand: Random): Stroke[] {
  const tilt = -0.03 + jitter(rand) * 0.05
  const start = Math.PI * (1.1 + jitter(rand) * 0.1)
  const sweep = -(Math.PI * 2 + 0.3 + rand() * 0.25) // counter-clockwise on screen
  const phase = rand() * Math.PI * 2
  const n = 72
  const points: Stroke = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const angle = start + sweep * t
    // Wobble, plus a slight outward drift so the overshoot does not retrace the start.
    const r = 1 + 0.03 * Math.sin(2 * angle + phase) + 0.05 * t
    const x = Math.cos(angle) * rx * r
    const y = Math.sin(angle) * ry * r
    const press = t < 0.1 ? lerp(0.4, 0.8, t / 0.1) : t > 0.85 ? lerp(0.8, 0.2, (t - 0.85) / 0.15) : 0.8
    points.push([cx + x * Math.cos(tilt) - y * Math.sin(tilt), cy + x * Math.sin(tilt) + y * Math.cos(tilt), press])
  }
  return [points]
}

/** Inks strokes with the current fill style. `size` is the pen's width at full pressure. */
export function ink(ctx: Ctx2D, strokes: readonly Stroke[], size: number) {
  for (const stroke of strokes) {
    const outline = getStroke(stroke, {
      size,
      thinning: 0.6,
      smoothing: 0.6,
      streamline: 0.2,
      simulatePressure: false,
      last: true,
    })
    if (outline.length < 3) continue
    ctx.beginPath()
    ctx.moveTo(outline[0]![0], outline[0]![1])
    // Through the midpoints, for a smooth edge.
    for (let i = 1; i < outline.length; i++) {
      const [x, y] = outline[i]!
      const [nx, ny] = outline[(i + 1) % outline.length]!
      ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2)
    }
    ctx.closePath()
    ctx.fill()
  }
}
