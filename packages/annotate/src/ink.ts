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
  /** Summed-area table of the pixels that are not paper at all: the desk, a laptop or a dark frame around the photo. */
  off: Float64Array
  /** The paper's colour over the whole page (median RGB). */
  paper: [number, number, number]
  /** Mean paper colour per \`PAPER_CELL\`-px cell (RGB, then a pixel count per cell): light changes across a photo. */
  paperCells: { cols: number; rows: number; rgb: Float64Array; count: Uint32Array }
}

/** Size of the cells the paper's local colour is averaged over. */
const PAPER_CELL = 24

/** Background, not paper: darker than this share of the paper's brightness, over a whole neighbourhood (a pen stroke is too thin to darken it). */
const OFF_PAGE = 0.55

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

  const paper = medianColour(page)
  const paperLum = 0.299 * paper[0] + 0.587 * paper[1] + 0.114 * paper[2]
  const mask = new Uint8Array(w * h)
  const offMask = new Uint8Array(w * h)
  const cols = Math.ceil(w / PAPER_CELL)
  const rows = Math.ceil(h / PAPER_CELL)
  const cells = { cols, rows, rgb: new Float64Array(cols * rows * 3), count: new Uint32Array(cols * rows) }
  const r = options.radius
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const red = data[i * 4]!
      const green = data[i * 4 + 1]!
      const blue = data[i * 4 + 2]!
      const box = { x1: Math.max(0, x - r), y1: Math.max(0, y - r), x2: Math.min(w, x + r + 1), y2: Math.min(h, y + r + 1) }
      const mean = boxSum(lumSum, w, box) / ((box.x2 - box.x1) * (box.y2 - box.y1))
      if (mean < paperLum * OFF_PAGE && lum[i]! < paperLum * OFF_PAGE) offMask[i] = 1
      if (red > green + 50 && red > blue + 50) continue
      if (lum[i]! < mean - options.contrast) mask[i] = 1
      else if (!offMask[i]) {
        const c = Math.floor(y / PAPER_CELL) * cols + Math.floor(x / PAPER_CELL)
        cells.rgb[c * 3]! += red
        cells.rgb[c * 3 + 1]! += green
        cells.rgb[c * 3 + 2]! += blue
        cells.count[c]!++
      }
    }
  }
  return { width: w, height: h, mask, sum: summedArea(mask, w, h), off: summedArea(offMask, w, h), paper, paperCells: cells }
}

/** The paper's own colour around \`box\` (one cell beyond it on each side), or the page's when none is seen there. */
export function paperNear(ink: InkMap, box: Rect): [number, number, number] {
  const { cols, rows, rgb, count } = ink.paperCells
  const cx1 = Math.max(0, Math.floor(box.x1 / PAPER_CELL) - 1)
  const cy1 = Math.max(0, Math.floor(box.y1 / PAPER_CELL) - 1)
  const cx2 = Math.min(cols - 1, Math.floor((box.x2 - 1) / PAPER_CELL) + 1)
  const cy2 = Math.min(rows - 1, Math.floor((box.y2 - 1) / PAPER_CELL) + 1)
  const sum = [0, 0, 0]
  let n = 0
  for (let cy = cy1; cy <= cy2; cy++) {
    for (let cx = cx1; cx <= cx2; cx++) {
      const c = cy * cols + cx
      for (let k = 0; k < 3; k++) sum[k]! += rgb[c * 3 + k]!
      n += count[c]!
    }
  }
  return n ? [Math.round(sum[0]! / n), Math.round(sum[1]! / n), Math.round(sum[2]! / n)] : ink.paper
}

/** A straight piece of an underline, from (x1, y1) to (x2, y2). */
export interface Segment {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** The steepest an underline follows the writing: about 12°. A phone photo rarely tilts a line more. */
const MAX_SLOPE = Math.tan((12 * Math.PI) / 180)

/**
 * The baseline under each line of writing in \`box\`, for an underline that
 * follows the writing: tilted where the line is tilted, one piece per line
 * when the box spans several, and broken where a wide gap separates words.
 * Lines are bands of the row profile; each band's baseline is a robust line
 * fit through the bottom of its ink, slice by slice (descenders and stray
 * strokes are outliers). Only lines centred inside \`target\` (the solver's own
 * box, before snapping widened it) count, and a line cut off by the box edge
 * is the next line's top, not one to underline. Ink-free boxes get one level
 * line under the box.
 */
export function baselines(ink: InkMap, box: Rect, target: Rect = box): Segment[] {
  const b = clip(box, ink.width, ink.height)
  const level: Segment[] = [{ x1: b.x1, y1: b.y2, x2: b.x2, y2: b.y2 }]
  if (b.x2 - b.x1 < 8 || b.y2 - b.y1 < 4 || inkIn(ink, b) < 8) return level
  const row = (y: number, x1 = b.x1, x2 = b.x2) => inkIn(ink, { x1, y1: y, x2, y2: y + 1 })
  // Rows of writing: runs where the (lightly smoothed) row profile rises above a quarter of its peak.
  // Lines that touch (a descender meeting the next line's top) still leave a valley that deep.
  const raw = Array.from({ length: b.y2 - b.y1 }, (_, i) => row(b.y1 + i))
  const profile = raw.map((_, i) => (raw[i - 1] ?? 0) * 0.25 + raw[i]! * 0.5 + (raw[i + 1] ?? 0) * 0.25)
  const peak = Math.max(...profile)
  let bands: { y1: number; y2: number }[] = []
  profile.forEach((v, i) => {
    if (v <= peak / 4) return
    const last = bands.at(-1)
    if (last && last.y2 >= b.y1 + i - 3) last.y2 = b.y1 + i + 1
    else bands.push({ y1: b.y1 + i, y2: b.y1 + i + 1 })
  })
  // A sliver of the line above or below (a few descenders caught by the box) is not a line of writing.
  const weight = bands.map((band) => inkIn(ink, { x1: b.x1, y1: band.y1, x2: b.x2, y2: band.y2 }))
  const heights = bands.map((band) => band.y2 - band.y1).sort((p, q) => p - q)
  const typical = heights[Math.floor(heights.length / 2)] ?? 0
  const tallest = heights.at(-1) ?? 0
  bands = bands.filter((band, i) => {
    const centre = (band.y1 + band.y2) / 2
    const cut = (band.y1 <= b.y1 + 1 || band.y2 >= b.y2 - 1) && band.y2 - band.y1 < tallest * 0.6
    // A drawn arrow, fraction bar or ruled line, not writing: thinner than a third of the tallest line,
    // or a short band whose ink piles into one or two rows (the shaft) with only an arrowhead around it.
    const rows = raw.slice(band.y1 - b.y1, band.y2 - b.y1)
    const core = rows.filter((v) => v >= Math.max(...rows) / 2).length
    const thin = band.y2 - band.y1 < tallest / 3 || (band.y2 - band.y1 < tallest / 2 && core <= Math.max(3, tallest * 0.15))
    return weight[i]! >= Math.max(...weight) * 0.25 && band.y2 - band.y1 >= typical * 0.4 && centre >= target.y1 && centre <= target.y2 && !cut && !thin
  })
  if (!bands.length) return level
  const segments: Segment[] = []
  for (const band of bands) {
    const bh = band.y2 - band.y1
    const top = Math.max(b.y1, Math.round(band.y1 - bh * 0.25))
    const bottom = Math.min(b.y2, Math.round(band.y2 + bh * 0.25))
    const step = Math.max(4, Math.round(bh * 0.5))
    // Per slice: the height above which all but the lowest twentieth of its ink lies.
    const slices: { x1: number; x2: number; y: number | null }[] = []
    for (let x = b.x1; x < b.x2; x += step) {
      const x2 = Math.min(b.x2, x + step)
      const total = inkIn(ink, { x1: x, y1: top, x2, y2: bottom })
      let y: number | null = null
      if (total >= 3) {
        let below = 0
        for (let yy = bottom - 1; yy >= top; yy--) {
          below += row(yy, x, x2)
          if (below >= total * 0.05) {
            y = yy + 1
            break
          }
        }
      }
      slices.push({ x1: x, x2, y })
    }
    const fit = fitLine(slices.filter((c) => c.y !== null).map((c) => [(c.x1 + c.x2) / 2, c.y!]))
    if (!fit) continue
    // Split where empty slices span more than two and a half line heights: separate words or phrases.
    let run: typeof slices = []
    const flush = () => {
      if (run.length) segments.push({ x1: run[0]!.x1, y1: fit(run[0]!.x1), x2: run.at(-1)!.x2, y2: fit(run.at(-1)!.x2) })
      run = []
    }
    let empty = 0
    for (const c of slices) {
      if (c.y === null) {
        empty += c.x2 - c.x1
        continue
      }
      if (empty > bh * 2.5) flush()
      empty = 0
      run.push(c)
    }
    flush()
  }
  return segments.length ? segments : level
}

/** Least-squares line through points, refitted without outliers, its slope capped at \`MAX_SLOPE\`. */
function fitLine(points: [number, number][]): ((x: number) => number) | null {
  if (!points.length) return null
  const solve = (ps: [number, number][]) => {
    const n = ps.length
    const mx = ps.reduce((a, p) => a + p[0], 0) / n
    const my = ps.reduce((a, p) => a + p[1], 0) / n
    const sxx = ps.reduce((a, p) => a + (p[0] - mx) ** 2, 0)
    const slope = n < 3 || sxx === 0 ? 0 : Math.max(-MAX_SLOPE, Math.min(MAX_SLOPE, ps.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / sxx))
    return { slope, c: my - slope * mx }
  }
  let { slope, c } = solve(points)
  const residuals = points.map(([x, y]) => Math.abs(y - (slope * x + c)))
  const mad = [...residuals].sort((p, q) => p - q)[Math.floor(residuals.length / 2)]!
  const kept = points.filter((_, i) => residuals[i]! <= Math.max(2, mad * 2.5))
  if (kept.length >= 2 && kept.length < points.length) ({ slope, c } = solve(kept))
  // The lowest kept point sets the height, so the line passes under the writing, not through it.
  const drop = Math.max(0, ...kept.map(([x, y]) => y - (slope * x + c)))
  return (x) => slope * x + c + drop
}

/** Per-channel median of about 20k sampled pixels: the paper, on any page that is mostly paper. */
function medianColour({ width, height, data }: Pixels): [number, number, number] {
  const total = width * height
  const stride = Math.max(1, Math.floor(total / 20000))
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  let n = 0
  for (let i = 0; i < total; i += stride, n++) for (let c = 0; c < 3; c++) hist[c]![data[i * 4 + c]!]!++
  const median = hist.map((hc) => {
    let seen = 0
    for (let v = 0; v < 256; v++) if ((seen += hc[v]!) * 2 >= n) return v
    return 255
  })
  return [median[0]!, median[1]!, median[2]!]
}

/** Number of non-paper (background) pixels inside `box`. */
export function offIn(ink: InkMap, box: Rect) {
  const clipped = clip(box, ink.width, ink.height)
  if (clipped.x2 <= clipped.x1 || clipped.y2 <= clipped.y1) return 0
  return boxSum(ink.off, ink.width, clipped)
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
 * cannot drag the box away; strokes that leave the search area (lines, borders)
 * are not writing and are ignored.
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
      // A stroke that runs out of the search area is longer than any word near the
      // box: the answer box's border, printed margin text, a ruled line. Skip it.
      if (stroke.x1 === 0 || stroke.y1 === 0 || stroke.x2 === rw || stroke.y2 === rh) continue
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

/** Area of `box` that overlaps marks already placed. */
export function overlapArea(box: Rect, taken: readonly Rect[]) {
  let area = 0
  for (const t of taken) {
    const w = Math.min(box.x2, t.x2) - Math.max(box.x1, t.x1)
    const h = Math.min(box.y2, t.y2) - Math.max(box.y1, t.y1)
    if (w > 0 && h > 0) area += w * h
  }
  return area
}

/** Cost weights: red marks are avoided even more firmly than the student's writing. */
const INK_COST = 10
const TAKEN_COST = 30
/** Per pixel of background under a text box: red on a dark desk is unreadable, so this outweighs even dense writing. */
const OFF_COST = 4

/**
 * Finds blank paper for a comment of `size` near `target`: the ring of spots
 * right around it first, then anywhere within a window around it. Covering the
 * student's ink or an earlier red mark costs far more than distance, so a
 * slightly farther clean spot wins. Returns the spot and its cost.
 */
export function blankSpot(ink: InkMap, target: Rect, size: { w: number; h: number }, taken: readonly Rect[] = [], gap = 8): { box: Rect; cost: number } {
  const cy = Math.round((target.y1 + target.y2) / 2 - size.h / 2)
  const cx = Math.round((target.x1 + target.x2) / 2 - size.w / 2)
  const candidates: Rect[] = []
  const at = (x: number, y: number) => candidates.push({ x1: Math.round(x), y1: Math.round(y), x2: Math.round(x) + size.w, y2: Math.round(y) + size.h })
  for (let shift = 0; shift <= 3; shift++) {
    const dy = shift * size.h
    for (const y of [cy, cy - dy, cy + dy]) {
      at(target.x2 + gap, y)
      at(target.x1 - gap - size.w, y)
    }
    for (const x of [cx, target.x1, target.x2 - size.w, cx - shift * size.w * 0.5, cx + shift * size.w * 0.5]) {
      at(x, target.y1 - gap - size.h - dy * 0.5)
      at(x, target.y2 + gap + dy * 0.5)
    }
  }
  // Wider: a grid of spots within about a quarter of the page around the target.
  const sx = Math.max(8, Math.round(size.w / 4))
  const sy = Math.max(8, Math.round(size.h / 3))
  for (let y = target.y1 - ink.height * 0.18 - size.h; y <= target.y2 + ink.height * 0.18; y += sy) {
    for (let x = target.x1 - ink.width * 0.25 - size.w; x <= target.x2 + ink.width * 0.25; x += sx) at(x, y)
  }
  const pad = 4
  const inside = candidates.filter((c) => c.x1 >= pad && c.y1 >= pad && c.x2 <= ink.width - pad && c.y2 <= ink.height - pad)
  const cost = (c: Rect) => {
    const dist = Math.hypot((c.x1 + c.x2) / 2 - (target.x1 + target.x2) / 2, (c.y1 + c.y2) / 2 - (target.y1 + target.y2) / 2)
    // Extra drag past a tenth of the page width, so comments stay visually attached to their line instead of jumping across sections.
    const near = ink.width / 10
    const drift = dist > near ? (dist - near) * 1.2 : 0
    return inkIn(ink, c) * INK_COST + offIn(ink, c) * OFF_COST + overlapArea(c, taken) * TAKEN_COST + dist + drift
  }
  if (!inside.length) {
    const box = clip({ x1: target.x2 + gap, y1: cy, x2: target.x2 + gap + size.w, y2: cy + size.h }, ink.width, ink.height)
    return { box, cost: cost(box) }
  }
  let best = inside[0]!
  let bestCost = cost(best)
  for (const c of inside) {
    const k = cost(c)
    if (k < bestCost) {
      best = c
      bestCost = k
    }
  }
  return { box: best, cost: bestCost }
}

/** Ink just around a text box counts this much per pixel: a number squeezed between lines looks cramped. */
const CROWD_COST = 2

/**
 * Finds a spot for a part's score where it plainly belongs to that part:
 * beside the part's first line on the left, else in the free space just under
 * its last line, else beside a lower line. Above the part is the last resort,
 * since a number there reads as the previous part's. Clear paper around the
 * number counts as well as under it, so open space wins over a tight gap.
 * A spot level with another graded part (`others`) would read as that part's
 * score, so it costs as much as writing over half the number.
 */
export function scoreSpot(
  ink: InkMap,
  part: Rect,
  size: { w: number; h: number },
  taken: readonly Rect[] = [],
  gap = 6,
  others: readonly Rect[] = [],
  edge = 4,
): Rect {
  // Kept this far inside the page: a number at the very edge looks cut off.
  const pad = edge
  // `inLine`: the spot starts a line of its own (under or above the part), so writing
  // to its right is another line's and counts as crowding. Beside the part, the paper
  // between the spot and the part counts instead: at the page edge next to a second
  // column, that is the other answer's writing.
  const options: { box: Rect; bias: number; inLine: boolean }[] = []
  const push = (x1: number, y1: number, bias: number, inLine = false) => {
    x1 = Math.round(x1)
    y1 = Math.round(y1)
    if (x1 >= pad && y1 >= pad && x1 + size.w <= ink.width - pad && y1 + size.h <= ink.height - pad) {
      options.push({ box: { x1, y1, x2: x1 + size.w, y2: y1 + size.h }, bias, inLine })
    }
  }
  // Left of the part, the page's left edge, and slightly inset (dodges a printed box border).
  const left = [part.x1 - gap - size.w, pad, pad + 10]
  const step = Math.max(4, Math.round(size.h / 2))
  for (const x of left) push(x, part.y1, 0)
  for (const dy of [gap, gap + size.h / 2]) for (const x of [part.x1, ...left]) push(x, part.y2 + dy, 10, true)
  for (let y = part.y1 + step; y <= part.y2 - size.h; y += step) for (const x of left) push(x, y, 15 + (y - part.y1) * 0.3)
  for (const x of [part.x1, ...left]) push(x, part.y1 - gap - size.h, 90, true)
  if (!options.length) return clip({ x1: pad, y1: part.y1, x2: pad + size.w, y2: part.y1 + size.h }, ink.width, ink.height)
  const cost = ({ box: c, bias, inLine }: (typeof options)[number]) => {
    const reach = inLine ? size.w * 2 : Math.max(gap / 2, part.x1 - c.x2 - gap / 2)
    const around = clip({ x1: c.x1 - gap / 2, y1: c.y1 - size.h / 2, x2: c.x2 + reach, y2: c.y2 + size.h / 2 }, ink.width, ink.height)
    const cy = (c.y1 + c.y2) / 2
    const misleading = others.some((o) => cy >= o.y1 && cy <= o.y2) ? size.w * size.h * INK_COST * 0.5 : 0
    return inkIn(ink, c) * INK_COST + offIn(ink, c) * OFF_COST + (inkIn(ink, around) - inkIn(ink, c)) * CROWD_COST + overlapArea(c, taken) * TAKEN_COST + misleading + bias
  }
  return options.reduce((best, o) => (cost(o) < cost(best) ? o : best)).box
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

/**
 * True when a page is one flat colour (an upload fault: a green or black
 * frame instead of the photo). A photo of blank white paper is not counted:
 * it is a blank answer, which the solver grades as such.
 */
export function isSingleColour(pixels: Pixels): boolean {
  const { width, height, data } = pixels
  const total = width * height
  if (!total) return false
  const stride = Math.max(1, Math.floor(total / 20000))
  const n = Math.ceil(total / stride)
  const median = medianColour(pixels)
  if (Math.min(...median) > 200) return false
  // Real pages measured (2026-11-25): at most 96% of pixels within 12 of the median colour,
  // and at least 1.3% far from it (writing, ruled lines). A flat upload: 100% and 0%.
  let near = 0
  let far = 0
  for (let i = 0; i < total; i += stride) {
    const d = Math.max(...[0, 1, 2].map((c) => Math.abs(data[i * 4 + c]! - median[c]!)))
    if (d <= 12) near++
    if (d > 64) far++
  }
  return near >= n * 0.99 && far <= n * 0.002
}
