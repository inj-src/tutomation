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

/** A smooth path through key points (Catmull-Rom), pressure interpolated between them. */
function spline(keys: readonly PenPoint[], perSegment = 8): Stroke {
  const points: Stroke = []
  for (let i = 0; i < keys.length - 1; i++) {
    const p0 = keys[Math.max(0, i - 1)]!
    const p1 = keys[i]!
    const p2 = keys[i + 1]!
    const p3 = keys[Math.min(keys.length - 1, i + 2)]!
    for (let j = i === 0 ? 0 : 1; j <= perSegment; j++) {
      const t = j / perSegment
      const t2 = t * t
      const t3 = t2 * t
      const at = (k: 0 | 1) => 0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)
      points.push([at(0), at(1), lerp(p1[2], p2[2], t)])
    }
  }
  return points
}

/** Nudges key points by up to `amount` (unit scale) and turns the whole shape by up to `degrees`. */
function wobble(keys: readonly PenPoint[], rand: Random, amount: number, angle: number): PenPoint[] {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return keys.map(([x, y, p]) => {
    const jx = x + jitter(rand) * amount
    const jy = y + jitter(rand) * amount
    return [jx * cos - jy * sin, jx * sin + jy * cos, p]
  })
}

const radians = (degrees: number) => (degrees * Math.PI) / 180

/**
 * Tick variants at unit scale (x right, y down; the turn at 0,0). The lead-in
 * and down-stroke are key points with the pen's pressure; the up-stroke is an
 * angle above horizontal, a length, and an outward bend (toward the lower
 * right, flattening the tail). The bend is never negative, so the tail is
 * straight or curves slightly outward, never back in.
 */
interface TickVariant {
  down: readonly PenPoint[]
  angle: number
  length: number
  bend: number
}

const TICKS: readonly TickVariant[] = [
  // Classic: short down-stroke, long straight flick.
  { down: [[-0.55, -0.7, 0.45], [-0.25, -0.3, 0.7]], angle: 58, length: 2.9, bend: 0.02 },
  // Hooked: the pen lands with a small curl before the down-stroke.
  { down: [[-0.8, -0.5, 0.3], [-0.66, -0.7, 0.45], [-0.45, -0.48, 0.65], [-0.2, -0.2, 0.85]], angle: 62, length: 2.7, bend: 0.03 },
  // Rounded: a soft bottom and a shorter flick.
  { down: [[-0.6, -0.9, 0.5], [-0.35, -0.35, 0.75], [-0.12, -0.02, 0.92]], angle: 54, length: 2.4, bend: 0.04 },
  // Quick: a tiny down-stroke and a long, flatter flick.
  { down: [[-0.3, -0.35, 0.55]], angle: 46, length: 3.4, bend: 0.06 },
]

function tickShape(variant: TickVariant, rand: Random): Stroke {
  const down = wobble(variant.down, rand, 0.05, 0)
  const angle = radians(variant.angle + jitter(rand) * 5)
  const length = variant.length * (1 + jitter(rand) * 0.1)
  const bend = variant.bend * (0.5 + rand())
  // Up-stroke direction (y down) and the outward side: its right, the lower right.
  const dir = [Math.cos(angle), -Math.sin(angle)] as const
  const out = [Math.sin(angle), Math.cos(angle)] as const
  const up: PenPoint[] = []
  for (let i = 1; i <= 6; i++) {
    const t = i / 6
    const offset = bend * length * t * t
    up.push([dir[0] * length * t + out[0] * offset, dir[1] * length * t + out[1] * offset, lerp(0.95, 0.04, t ** 1.4)])
  }
  return spline([...down, [0, 0, 0.95], ...up])
}

/** Cross variants in a unit square: two strokes each, with where the pen presses and lifts. */
const CROSSES: readonly (readonly (readonly PenPoint[])[])[] = [
  // Even X, both strokes top to bottom.
  [
    [[0, 0, 0.5], [0.5, 0.52, 0.9], [1, 1, 0.3]],
    [[1, 0, 0.5], [0.5, 0.48, 0.9], [0, 1, 0.3]],
  ],
  // Long first stroke, the second shorter and steeper, crossing high.
  [
    [[-0.05, -0.05, 0.5], [0.48, 0.45, 0.9], [1.05, 1.05, 0.25]],
    [[0.85, 0.05, 0.6], [0.5, 0.42, 0.85], [0.18, 0.88, 0.3]],
  ],
  // The second stroke goes up from the bottom left.
  [
    [[0.02, 0, 0.5], [0.52, 0.5, 0.9], [0.98, 1, 0.3]],
    [[0, 1, 0.55], [0.5, 0.52, 0.9], [1.02, -0.02, 0.2]],
  ],
  // Quick: slightly bowed strokes, the second with a small lead-in hook.
  [
    [[0.05, 0.02, 0.45], [0.45, 0.55, 0.9], [0.95, 0.98, 0.25]],
    [[0.88, -0.04, 0.3], [0.95, 0.04, 0.6], [0.5, 0.5, 0.9], [0.03, 0.95, 0.25]],
  ],
]

export function tickStrokes(height: number, at: { left?: number; cx?: number; cy: number }, rand: Random): Stroke[] {
  const variant = TICKS[Math.floor(rand() * TICKS.length)]!
  const tilt = radians(jitter(rand) * 5)
  const turned = tickShape(variant, rand).map(([x, y, p]): PenPoint => [x * Math.cos(tilt) - y * Math.sin(tilt), x * Math.sin(tilt) + y * Math.cos(tilt), p])
  return fit([turned], height * (1 + jitter(rand) * 0.12), at)
}

/** A cross of about `size` px with its left edge at `left`. */
export function crossStrokes(size: number, left: number, cy: number, rand: Random): Stroke[] {
  const variant = CROSSES[Math.floor(rand() * CROSSES.length)]!
  const angle = radians(jitter(rand) * 6)
  return fit(
    variant.map((keys) => spline(wobble(keys, rand, 0.05, angle))),
    size * (1 + jitter(rand) * 0.1),
    { left, cy },
  )
}

/**
 * An underline along \`path\` (from \`baselines\`: tilted with the writing, bent
 * where it follows the gap between lines): one stroke, pressed hardest early
 * and lifting at the end, overshooting its ends a little. The hand's sag and
 * drift grow with the length but never past \`maxBend\` px, so a long line
 * cannot wander into the line below.
 */
export function underlineStroke(path: readonly (readonly [number, number])[], rand: Random, maxBend = Infinity): Stroke[] {
  const [x1, y1] = path[0]!
  const [x2, y2] = path.at(-1)!
  const len = Math.hypot(x2 - x1, y2 - y1)
  if (!len) return []
  const ux = (x2 - x1) / len
  const uy = (y2 - y1) / len
  const cap = (v: number) => Math.max(-maxBend, Math.min(maxBend, v))
  // Sideways drift (positive is below the line): ends wander a little, the middle sags up, all within maxBend.
  const startOff = cap(jitter(rand) * len * 0.008)
  const endOff = cap(jitter(rand) * len * 0.015)
  const bow = cap(len * (-0.01 + jitter(rand) * 0.0075))
  const before = len * 0.02 * rand()
  const after = len * 0.03 * rand()
  // Key points every ~1/12 of the length along the path, plus the overshoot at each end.
  const n = Math.max(2, Math.min(12, Math.round(len / 12)))
  const lengths = [0]
  for (let i = 1; i < path.length; i++) lengths.push(lengths[i - 1]! + Math.hypot(path[i]![0] - path[i - 1]![0], path[i]![1] - path[i - 1]![1]))
  const total = lengths.at(-1)!
  const at = (d: number): Vec => {
    if (d <= 0) return [x1 + ux * d, y1 + uy * d]
    if (d >= total) return [x2 + ux * (d - total), y2 + uy * (d - total)]
    const i = lengths.findIndex((l) => l >= d)
    const t = (d - lengths[i - 1]!) / (lengths[i]! - lengths[i - 1]!)
    return [lerp(path[i - 1]![0], path[i]![0], t), lerp(path[i - 1]![1], path[i]![1], t)]
  }
  const press = (t: number) => (t < 0.15 ? lerp(0.5, 0.85, t / 0.15) : lerp(0.85, 0.3, (t - 0.15) / 0.85))
  const keys = Array.from({ length: n + 1 }, (_, i): PenPoint => {
    const t = i / n
    const [x, y] = at(-before + (total + before + after) * t)
    const off = cap(lerp(startOff, endOff, t) + bow * 4 * t * (1 - t))
    return [x - uy * off, y + ux * off, press(t)]
  })
  return [spline(keys, Math.max(2, Math.ceil(28 / n)))]
}

/** The ways a word is ringed, as a teacher might: see \`ovalStroke\`. */
export const OVALS = ["loop", "double", "open", "lopsided"] as const
export type OvalStyle = (typeof OVALS)[number]

/**
 * An oval round a word, starting near the upper left and going round
 * counter-clockwise, with a slight wobble in its radius. Wide ovals
 * (\`rx > 2.2 * ry\`) use a gentle superellipse so corners stay inside without
 * the ends flaring into neighbouring words. Without \`style\`, one is picked
 * from \`rand\`, so a page shows a natural mix:
 *  - loop: once round, overshooting its start a little;
 *  - double: round again, the second pass a touch wider and lighter;
 *  - open: stops just short of its start, leaving a small gap;
 *  - lopsided: fuller on one side, its tail pulling out past the start.
 * The radius never dips below the one asked for, so the word stays inside.
 */
export function ovalStroke(cx: number, cy: number, rx: number, ry: number, rand: Random, style?: OvalStyle): Stroke[] {
  const kind = style ?? OVALS[Math.floor(rand() * OVALS.length)]!
  const tilt = -0.03 + jitter(rand) * 0.06
  const start = Math.PI * (1.1 + jitter(rand) * 0.1)
  const turn = Math.PI * 2
  const sweep = -(kind === "double" ? turn * (1.5 + rand() * 0.2) : kind === "open" ? turn - 0.35 - rand() * 0.25 : turn + 0.3 + rand() * 0.25)
  const phase = rand() * turn
  const exp = rx > ry * 2.2 ? 0.78 : 1
  const shape = (v: number) => (exp === 1 ? v : Math.sign(v) * Math.abs(v) ** exp)
  const n = kind === "double" ? 110 : 72
  const points: Stroke = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const angle = start + sweep * t
    const turned = (Math.abs(sweep) * t) / turn
    // Wobble, plus a slight outward drift so the overshoot does not retrace the start.
    let r = 1 + 0.03 * Math.sin(2 * angle + phase) + 0.05 * t
    if (kind === "double") r += turned > 1 ? 0.07 * (turned - 1) * 2 : 0
    if (kind === "lopsided") r += 0.08 * (1 + Math.cos(angle - phase)) + (t > 0.85 ? 0.5 * (t - 0.85) : 0)
    const x = shape(Math.cos(angle)) * rx * r
    const y = shape(Math.sin(angle)) * ry * r
    const lift = kind === "double" && turned > 1 ? 0.7 : 0.8
    const press = t < 0.1 ? lerp(0.4, 0.8, t / 0.1) : t > 0.85 ? lerp(lift, 0.2, (t - 0.85) / 0.15) : lift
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

/**
 * A strike: one long stroke across a whole answer, corner to corner, from the
 * top left down to the bottom right, bowing a little and lifting at the end.
 */
export function strikeStroke(box: Rect, rand: Random): Stroke[] {
  const w = box.x2 - box.x1
  const h = box.y2 - box.y1
  const a: Vec = [box.x1 + w * (0.04 + rand() * 0.04), box.y1 + h * (0.04 + rand() * 0.05)]
  const b: Vec = [box.x2 - w * (0.03 + rand() * 0.04), box.y2 - h * (0.04 + rand() * 0.05)]
  const press = (t: number) => (t < 0.1 ? lerp(0.5, 0.9, t / 0.1) : lerp(0.9, 0.35, (t - 0.1) / 0.9))
  return [curve(a, bowed(a, b, 0.03 + jitter(rand) * 0.02), b, press, 32)]
}

/** The ways a score is underlined, as a teacher might: see `scoreLineStrokes`. */
export const SCORE_LINES = ["straight", "swoosh", "double", "flick"] as const
export type ScoreLine = (typeof SCORE_LINES)[number]

/**
 * The line under a score, from `x1` to `x2` at height `y`, rising slightly to
 * the right (3–7°). `size` is the number's font size. Without `variant`, one is
 * picked from `rand`, so a page shows a natural mix.
 *  - straight: one firm stroke, lifting at the end;
 *  - swoosh: a shallow smile, its tail lifting up;
 *  - double: two strokes, the second shorter and a little lower;
 *  - flick: a stroke ending in a short upward flick.
 */
export function scoreLineStrokes(x1: number, x2: number, y: number, size: number, rand: Random, variant?: ScoreLine): Stroke[] {
  const kind = variant ?? SCORE_LINES[Math.floor(rand() * SCORE_LINES.length)]!
  const rise = Math.tan(radians(3 + rand() * 4))
  // Tilt about the left end: further right sits higher (y points down).
  const tilt = (s: Stroke): Stroke => s.map(([x, py, p]) => [x, py - (x - x1) * rise, p])
  const len = x2 - x1
  const press = (t: number) => (t < 0.12 ? lerp(0.5, 0.9, t / 0.12) : lerp(0.9, 0.35, (t - 0.12) / 0.88))
  const line = (from: number, to: number, at: number, bow: number): Stroke => {
    const a: Vec = [from, at + jitter(rand) * size * 0.04]
    const b: Vec = [to, at + jitter(rand) * size * 0.04]
    return curve(a, bowed(a, b, bow), b, press, 20)
  }
  switch (kind) {
    case "straight":
      return [tilt(line(x1, x2, y, jitter(rand) * 0.015))]
    case "swoosh": {
      const body = line(x1, x2 - len * 0.12, y, 0.05)
      const end = body[body.length - 1]!
      const tail = curve([end[0], end[1]], [end[0] + len * 0.08, end[1]], [x2, end[1] - size * 0.28], (t) => lerp(0.4, 0.15, t), 8)
      return [tilt([...body, ...tail.slice(1)])]
    }
    case "double":
      return [tilt(line(x1, x2, y, jitter(rand) * 0.02)), tilt(line(x1 + len * 0.1, x2 - len * 0.1, y + size * 0.24, jitter(rand) * 0.02))]
    case "flick": {
      const body = line(x1, x2, y, jitter(rand) * 0.015)
      const end = body[body.length - 1]!
      const flick = curve([end[0], end[1]], [end[0] + size * 0.06, end[1] - size * 0.08], [end[0] + size * 0.1, end[1] - size * 0.34], (t) => lerp(0.45, 0.1, t), 6)
      return [tilt([...body, ...flick.slice(1)])]
    }
  }
}
