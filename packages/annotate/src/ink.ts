import type { Pixels, Rect } from "./types"

export interface InkOptions {
  /** Half-size of the neighbourhood a pixel is compared with (31×31 px by default). */
  radius: number
  /** How much darker than its neighbourhood a pixel must be to count as ink (0–255). */
  contrast: number
  /** Ink clusters smaller than this many pixels are specks: watermark dots, noise. */
  minStroke: number
}

export const DEFAULT_INK: InkOptions = { radius: 15, contrast: 22, minStroke: 12 }

/** Ink map of a page: 1 where the student wrote, 0 for paper, shadows, show-through and red print. */
export interface InkMap {
  width: number
  height: number
  mask: Uint8Array
  /** Summed-area table of `mask`, (width+1)×(height+1), for counting ink in any box at once. */
  sum: Float64Array
}

/**
 * Adaptive threshold: a pixel is ink when it is clearly darker than the average
 * of its own neighbourhood. A grey photo background or a shadow lowers that
 * average too, so it does not become ink; faint show-through from the back of
 * the page stays under the contrast bar. Reddish pixels (printed margins, our
 * own marks) are never ink.
 */
export function inkMap(page: Pixels, options: InkOptions = DEFAULT_INK): InkMap {
  const { width: w, height: h, data } = page
  const lum = new Float64Array(w * h)
  for (let i = 0; i < w * h; i++) {
    lum[i] = 0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!
  }
  const lumSum = summedArea(lum, w, h)

  const mask = new Uint8Array(w * h)
  const r = options.radius
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const red = data[i * 4]!
      const green = data[i * 4 + 1]!
      const blue = data[i * 4 + 2]!
      if (red > green + 50 && red > blue + 50) continue
      const box = { x1: Math.max(0, x - r), y1: Math.max(0, y - r), x2: Math.min(w, x + r + 1), y2: Math.min(h, y + r + 1) }
      const mean = boxSum(lumSum, w, box) / ((box.x2 - box.x1) * (box.y2 - box.y1))
      if (lum[i]! < mean - options.contrast) mask[i] = 1
    }
  }
  return { width: w, height: h, mask, sum: summedArea(mask, w, h) }
}

/** Number of ink pixels inside `box`. */
export function inkIn(ink: InkMap, box: Rect) {
  const clipped = clip(box, ink.width, ink.height)
  if (clipped.x2 <= clipped.x1 || clipped.y2 <= clipped.y1) return 0
  return boxSum(ink.sum, ink.width, clipped)
}

export interface Snap {
  /** The box to draw around: the snapped box, or the solver's own when snapping was refused. */
  box: Rect
  snapped: boolean
}

/**
 * Tightens the solver's box to the student's ink. Only ink near the box is
 * looked at (`margin` px around it), and only strokes whose centre lies inside
 * the solver's box count, so a tail poking in from the line above or below
 * cannot drag the box away.
 */
export function snapToInk(ink: InkMap, target: Rect, margin: number, options: InkOptions = DEFAULT_INK): Snap {
  const region = clip({ x1: target.x1 - margin, y1: target.y1 - margin, x2: target.x2 + margin, y2: target.y2 + margin }, ink.width, ink.height)
  const rw = region.x2 - region.x1
  const rh = region.y2 - region.y1
  if (rw <= 0 || rh <= 0) return { box: target, snapped: false }

  const seen = new Uint8Array(rw * rh)
  const stack: number[] = []
  let union: Rect | null = null
  for (let sy = 0; sy < rh; sy++) {
    for (let sx = 0; sx < rw; sx++) {
      const start = sy * rw + sx
      if (seen[start] || !ink.mask[(region.y1 + sy) * ink.width + region.x1 + sx]) continue
      // One stroke: every ink pixel 8-connected to this one, within the region.
      let count = 0
      const stroke = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity }
      seen[start] = 1
      stack.push(start)
      while (stack.length) {
        const p = stack.pop()!
        const px = p % rw
        const py = (p - px) / rw
        count++
        stroke.x1 = Math.min(stroke.x1, px)
        stroke.y1 = Math.min(stroke.y1, py)
        stroke.x2 = Math.max(stroke.x2, px + 1)
        stroke.y2 = Math.max(stroke.y2, py + 1)
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx
            const ny = py + dy
            if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue
            const n = ny * rw + nx
            if (seen[n] || !ink.mask[(region.y1 + ny) * ink.width + region.x1 + nx]) continue
            seen[n] = 1
            stack.push(n)
          }
        }
      }
      if (count < options.minStroke) continue
      const cx = region.x1 + (stroke.x1 + stroke.x2) / 2
      const cy = region.y1 + (stroke.y1 + stroke.y2) / 2
      if (cx < target.x1 || cx > target.x2 || cy < target.y1 || cy > target.y2) continue
      const abs = { x1: region.x1 + stroke.x1, y1: region.y1 + stroke.y1, x2: region.x1 + stroke.x2, y2: region.y1 + stroke.y2 }
      union = union
        ? { x1: Math.min(union.x1, abs.x1), y1: Math.min(union.y1, abs.y1), x2: Math.max(union.x2, abs.x2), y2: Math.max(union.y2, abs.y2) }
        : abs
    }
  }
  if (!union || !acceptSnap(target, union, margin)) return { box: target, snapped: false }
  return { box: union, snapped: true }
}

/**
 * Decides whether the snapped box can replace the solver's box.
 *
 * Snapping should only ever make a mark *tighter* around what the solver
 * meant. It must never move a mark somewhere else. `margin` is the search
 * distance in pixels (about half a grid cell), a natural unit for "moved too far".
 */
export function acceptSnap(target: Rect, snapped: Rect, margin: number): boolean {
  const width = (r: Rect) => r.x2 - r.x1
  const centre = (r: Rect) => ({ x: (r.x1 + r.x2) / 2, y: (r.y1 + r.y2) / 2 })
  // Shrinking: the solver meant more than the strokes found, e.g. a whole phrase
  // of which only one word's centre fell inside. Keep its full width.
  if (width(snapped) < width(target) * 0.4) return false
  // Growing: strokes may reach a little past the box (only their centre must be
  // inside), but reaching far past it means a neighbouring line was caught.
  const overshoot = Math.max(target.x1 - snapped.x1, snapped.x2 - target.x2, target.y1 - snapped.y1, snapped.y2 - target.y2)
  if (overshoot > margin) return false
  // Moving: a centre far from the solver's is different writing.
  const a = centre(target)
  const b = centre(snapped)
  return Math.hypot(a.x - b.x, a.y - b.y) <= margin
}

/**
 * Finds a spot for a `size` box (a comment's text) near `target` that covers
 * as little ink as possible, preferring the right, then left, above, below.
 */
export function blankSpot(ink: InkMap, target: Rect, size: { w: number; h: number }, gap = 6): Rect {
  const cy = Math.round((target.y1 + target.y2) / 2 - size.h / 2)
  const cx = Math.round((target.x1 + target.x2) / 2 - size.w / 2)
  const candidates: Rect[] = []
  for (let shift = 0; shift <= 3; shift++) {
    const dy = shift * size.h
    for (const y of [cy, cy - dy, cy + dy]) {
      candidates.push({ x1: target.x2 + gap, y1: y, x2: target.x2 + gap + size.w, y2: y + size.h })
      candidates.push({ x1: target.x1 - gap - size.w, y1: y, x2: target.x1 - gap, y2: y + size.h })
    }
    for (const x of [cx, cx - shift * size.w * 0.5, cx + shift * size.w * 0.5]) {
      candidates.push({ x1: x, y1: target.y1 - gap - size.h, x2: x + size.w, y2: target.y1 - gap })
      candidates.push({ x1: x, y1: target.y2 + gap, x2: x + size.w, y2: target.y2 + gap + size.h })
    }
  }
  const inside = candidates.filter((c) => c.x1 >= 0 && c.y1 >= 0 && c.x2 <= ink.width && c.y2 <= ink.height)
  if (!inside.length) return clip({ x1: target.x2 + gap, y1: cy, x2: target.x2 + gap + size.w, y2: cy + size.h }, ink.width, ink.height)
  // Ink covered dominates; distance only breaks near-ties, so a slightly farther clean spot wins.
  const cost = (c: Rect) => inkIn(ink, c) * 10 + Math.hypot((c.x1 + c.x2) / 2 - (target.x1 + target.x2) / 2, (c.y1 + c.y2) / 2 - (target.y1 + target.y2) / 2)
  return inside.reduce((best, c) => (cost(c) < cost(best) ? c : best))
}

/**
 * Finds a spot for a part's score on its left: beside the part's first line,
 * moving down the part if that spot has writing, and falling back to the
 * page's left edge when the part starts at the margin.
 */
export function leftSpot(ink: InkMap, part: Rect, size: { w: number; h: number }, gap = 6): Rect {
  const candidates: Rect[] = []
  for (let y = part.y1; y <= Math.max(part.y1, part.y2 - size.h); y += Math.max(4, Math.round(size.h / 2))) {
    for (const x1 of [part.x1 - gap - size.w, 4]) {
      if (x1 >= 0) candidates.push({ x1, y1: y, x2: x1 + size.w, y2: y + size.h })
    }
  }
  if (!candidates.length) return clip({ x1: 4, y1: part.y1, x2: 4 + size.w, y2: part.y1 + size.h }, ink.width, ink.height)
  // Ink covered dominates; then the higher spot, nearer the part's first line, wins.
  const cost = (c: Rect) => inkIn(ink, c) * 10 + (c.y1 - part.y1) * 0.5 + (part.x1 - c.x2) * 0.05
  return candidates.reduce((best, c) => (cost(c) < cost(best) ? c : best))
}

function clip(box: Rect, w: number, h: number): Rect {
  return { x1: Math.max(0, Math.floor(box.x1)), y1: Math.max(0, Math.floor(box.y1)), x2: Math.min(w, Math.ceil(box.x2)), y2: Math.min(h, Math.ceil(box.y2)) }
}

function summedArea(values: ArrayLike<number>, w: number, h: number) {
  const sum = new Float64Array((w + 1) * (h + 1))
  for (let y = 0; y < h; y++) {
    let row = 0
    for (let x = 0; x < w; x++) {
      row += values[y * w + x]!
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1]! + row
    }
  }
  return sum
}

function boxSum(sum: ArrayLike<number>, w: number, box: Rect) {
  const s = w + 1
  return sum[box.y2 * s + box.x2]! - sum[box.y1 * s + box.x2]! - sum[box.y2 * s + box.x1]! + sum[box.y1 * s + box.x1]!
}
