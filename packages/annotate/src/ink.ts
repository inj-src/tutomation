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

/** An underline's path, left to right, in pixels: two points when straight, more where it bends. */
export type Path = [number, number][]

/** The steepest an underline follows the writing: about 12°. A phone photo rarely tilts a line more. */
const MAX_SLOPE = Math.tan((12 * Math.PI) / 180)
/** Tilts tried, in whole degrees either way, when finding the lines of writing in a box. */
const SKEW_DEGREES = 10
const MAX_SKEW = Math.tan((SKEW_DEGREES * Math.PI) / 180)

/**
 * Where to underline each line of writing in \`box\`: tilted where the line is
 * tilted, one piece per line when the box spans several, and broken where a
 * wide gap separates words. Lines are bands of the row profile; each band's
 * baseline is a robust line fit through the bottom of its ink, slice by slice
 * (descenders and stray strokes are outliers). Only lines centred inside
 * \`target\` (the solver's own box, before snapping widened it) count, and a
 * line cut off by the box edge is the next line's top, not one to underline.
 *
 * The path sits \`clearance\` below the baseline, but follows the gap between
 * lines: where the next line's writing rises close, the path bends up into the
 * middle of the gap, and where the gap closes altogether the pen lifts over it.
 * Ink-free boxes get one level line under the box.
 */
export function baselines(ink: InkMap, box: Rect, target: Rect = box, clearance = 0): Path[] {
  const b = clip(box, ink.width, ink.height)
  const level: Path[] = [
    [
      [b.x1, b.y2 + clearance],
      [b.x2, b.y2 + clearance],
    ],
  ]
  if (b.x2 - b.x1 < 8 || b.y2 - b.y1 < 4 || inkIn(ink, b) < 8) return level
  const row = (y: number, x1 = b.x1, x2 = b.x2) => inkIn(ink, { x1, y1: y, x2, y2: y + 1 })
  // Lines of writing run along the page's tilt, not always level: find it first (the tilt whose row
  // profile has the sharpest peaks), then read rows along it. \`lift(x)\` is how far a line at x sits
  // below where it crosses the box's middle.
  const cx = (b.x1 + b.x2) / 2
  const pixels: [number, number][] = []
  for (let y = b.y1; y < b.y2; y++) for (let x = b.x1; x < b.x2; x++) if (ink.mask[y * ink.width + x]) pixels.push([x, y])
  const reach = Math.ceil(MAX_SKEW * (b.x2 - b.x1) * 0.5) + 1
  const profileAt = (tilt: number) => {
    const counts = new Array<number>(b.y2 - b.y1 + reach * 2).fill(0)
    for (const [x, y] of pixels) counts[Math.round(y - tilt * (x - cx)) - b.y1 + reach]!++
    return counts
  }
  let skew = 0
  let raw = profileAt(0)
  let sharp = raw.reduce((a, v) => a + v * v, 0)
  // A box not much wider than tall (a formula, a word or two) shows no line to read a tilt from.
  const long = b.x2 - b.x1 >= (b.y2 - b.y1) * 4
  for (let deg = 1; long && deg <= SKEW_DEGREES; deg++)
    for (const sign of [1, -1]) {
      const tilt = Math.tan((sign * deg * Math.PI) / 180)
      const counts = profileAt(tilt)
      const score = counts.reduce((a, v) => a + v * v, 0)
      // Only a clearly sharper profile moves away from level, so noise doesn't tilt a level line.
      if (score > sharp * 1.03) [skew, raw, sharp] = [tilt, counts, score]
    }
  const lift = (x: number) => skew * (x - cx)
  const slant = Math.abs(lift(b.x1))
  const y0 = b.y1 - reach // the page height (at the box's middle) of profile index 0
  // Rows of writing: runs where the (lightly smoothed) row profile rises above a quarter of its peak.
  // Lines that touch (a descender meeting the next line's top) still leave a valley that deep.
  const profile = raw.map((_, i) => (raw[i - 1] ?? 0) * 0.25 + raw[i]! * 0.5 + (raw[i + 1] ?? 0) * 0.25)
  const peak = Math.max(...profile)
  let bands: { y1: number; y2: number }[] = []
  profile.forEach((v, i) => {
    if (v <= peak / 4) return
    const last = bands.at(-1)
    if (last && last.y2 >= y0 + i - 3) last.y2 = y0 + i + 1
    else bands.push({ y1: y0 + i, y2: y0 + i + 1 })
  })
  // A sliver of the line above or below (a few descenders caught by the box) is not a line of writing.
  const weight = bands.map((band) => raw.slice(band.y1 - y0, band.y2 - y0).reduce((a, v) => a + v, 0))
  const heights = bands.map((band) => band.y2 - band.y1).sort((p, q) => p - q)
  const typical = heights[Math.floor(heights.length / 2)] ?? 0
  const tallest = heights.at(-1) ?? 0
  bands = bands.filter((band, i) => {
    const centre = (band.y1 + band.y2) / 2
    // Along a tilt, the box's top and bottom edges slant by up to \`slant\` either way.
    const cut = (band.y1 <= b.y1 + slant + 1 || band.y2 >= b.y2 - slant - 1) && band.y2 - band.y1 < tallest * 0.6
    // A drawn arrow, fraction bar or ruled line, not writing: thinner than a third of the tallest line,
    // or a short band whose ink piles into one or two rows (the shaft) with only an arrowhead around it.
    const rows = raw.slice(band.y1 - y0, band.y2 - y0)
    const core = rows.filter((v) => v >= Math.max(...rows) / 2).length
    const thin = band.y2 - band.y1 < tallest / 3 || (band.y2 - band.y1 < tallest / 2 && core <= Math.max(3, tallest * 0.15))
    return weight[i]! >= Math.max(...weight) * 0.25 && band.y2 - band.y1 >= typical * 0.4 && centre >= target.y1 && centre <= target.y2 && !cut && !thin
  })
  if (!bands.length) return level
  const paths: Path[] = []
  for (const band of bands) {
    const bh = band.y2 - band.y1
    const step = Math.max(4, Math.round(bh * 0.5))
    // Per slice, along the tilt: the height above which all but the lowest twentieth of its ink lies.
    const slices: { x1: number; x2: number; y: number | null }[] = []
    for (let x = b.x1; x < b.x2; x += step) {
      const x2 = Math.min(b.x2, x + step)
      const shift = lift((x + x2) / 2)
      const top = Math.max(b.y1, Math.round(band.y1 + shift - bh * 0.25))
      const bottom = Math.min(b.y2, Math.round(band.y2 + shift + bh * 0.25))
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
    let first = -1
    let last = -1
    let empty = 0
    const flush = () => {
      if (first >= 0) paths.push(...gutter(ink, slices.slice(first, last + 1), fit, bh, Math.max(bh, tallest), clearance))
      first = -1
    }
    slices.forEach((c, i) => {
      if (c.y === null) {
        empty += c.x2 - c.x1
        return
      }
      if (empty > bh * 2.5) flush()
      empty = 0
      if (first < 0) first = i
      last = i
    })
    flush()
  }
  return paths.length ? paths : level
}

/**
 * The path under one run of writing (band height \`bh\`, letters up to \`lh\`
 * tall), slice by slice: \`clearance\` below its
 * baseline \`fit\`, unless the next line's writing rises closer than that, when
 * it bends up into the middle of the gap. Where the gap is too narrow for the
 * pen, the path breaks. The heights are smoothed (each slice takes the highest
 * of its neighbours, then their mean), which bends the path gently and never
 * lower than any slice allows.
 */
function gutter(ink: InkMap, slices: readonly { x1: number; x2: number }[], fit: (x: number) => number, bh: number, lh: number, clearance: number): Path[] {
  const pen = clearance / 1.5
  const bases = slices.map(({ x1, x2 }) => fit((x1 + x2) / 2))
  const region = clip(
    { x1: slices[0]!.x1, y1: Math.floor(Math.min(...bases) - lh), x2: slices.at(-1)!.x2, y2: Math.ceil(Math.max(...bases) + lh * 1.5) },
    ink.width,
    ink.height,
  )
  const { strokes, id } = strokesIn(ink, region)
  const ys = slices.map(({ x1, x2 }, i) => {
    const base = bases[i]!
    const want = base + clearance
    // The next line's top: the first ink under the baseline that isn't this line's own. A stroke that
    // reaches up into this line is its own (a descender) down to most of a line height below it;
    // further down, it has run on into the next line. A small mark just under the line (a detached
    // ু, a dot) is its own too.
    let cap = Infinity
    for (let x = x1; x < x2; x++)
      for (let y = Math.max(region.y1, Math.floor(base)); y < Math.min(region.y2, cap); y++) {
        const stroke = strokes[id(x, y)]
        if (!stroke) continue
        const attached = stroke.y1 < base - lh * 0.3
        const mark = !attached && stroke.y2 - stroke.y1 < lh * 0.5 && stroke.y1 < base + lh * 0.5
        if ((attached && y <= base + lh * 0.8) || mark) continue
        cap = Math.min(cap, y)
        break
      }
    if (want <= cap - clearance) return want
    return cap - base >= pen * 1.2 ? (base + cap) / 2 : null
  })
  const paths: Path[] = []
  let run: number[] = []
  const flush = () => {
    if (run.length) {
      const near = (i: number) => run.slice(Math.max(0, i - 2), i + 3)
      const high = run.map((_, i) => Math.min(...near(i).map((j) => ys[j]!)))
      const smooth = high.map((_, i) => {
        const window = high.slice(Math.max(0, i - 2), i + 3)
        return window.reduce((a, v) => a + v, 0) / window.length
      })
      const s0 = slices[run[0]!]!
      const s1 = slices[run.at(-1)!]!
      if (s1.x2 - s0.x1 >= bh) {
        const points: Path = [[s0.x1, smooth[0]!], ...run.map((j, i): [number, number] => [(slices[j]!.x1 + slices[j]!.x2) / 2, smooth[i]!]), [s1.x2, smooth.at(-1)!]]
        paths.push(straighten(points))
      }
    }
    run = []
  }
  ys.forEach((y, i) => {
    if (y === null) flush()
    else run.push(i)
  })
  flush()
  return paths
}

/** Drops points that lie on the line between their neighbours, so a straight run is just its two ends. */
function straighten(points: Path): Path {
  const out: Path = [points[0]!]
  for (let i = 1; i < points.length - 1; i++) {
    const [ax, ay] = out.at(-1)!
    const [bx, by] = points[i + 1]!
    const [px, py] = points[i]!
    if (Math.abs(ay + ((by - ay) * (px - ax)) / (bx - ax || 1) - py) > 0.5) out.push(points[i]!)
  }
  out.push(points.at(-1)!)
  return out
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
  if (region.x2 <= region.x1 || region.y2 <= region.y1) return { box: target, snapped: false }
  let union: Rect | null = null
  for (const stroke of strokesIn(ink, region).strokes) {
    if (stroke.count < options.minStroke) continue
    // A stroke that runs out of the search area is longer than any word near the
    // box: the answer box's border, printed margin text, a ruled line. Skip it.
    if (stroke.x1 === region.x1 || stroke.y1 === region.y1 || stroke.x2 === region.x2 || stroke.y2 === region.y2) continue
    const cx = (stroke.x1 + stroke.x2) / 2
    const cy = (stroke.y1 + stroke.y2) / 2
    if (cx < target.x1 || cx > target.x2 || cy < target.y1 || cy > target.y2) continue
    union = union
      ? { x1: Math.min(union.x1, stroke.x1), y1: Math.min(union.y1, stroke.y1), x2: Math.max(union.x2, stroke.x2), y2: Math.max(union.y2, stroke.y2) }
      : { x1: stroke.x1, y1: stroke.y1, x2: stroke.x2, y2: stroke.y2 }
  }
  if (!union || !acceptSnap(target, union, margin)) return { box: target, snapped: false }
  return { box: union, snapped: true }
}

/** Bounds of the writing, leaving out the printed SAQ border and instructions to its right. */
export function answerBounds(ink: InkMap, saq = false): Rect | undefined {
  const { width, height } = ink
  let right = width
  if (saq) {
    for (let x = Math.floor(width * 0.94); x < width; x++) {
      if (inkIn(ink, { x1: x, y1: 0, x2: x + 1, y2: height }) < height / 2) continue
      right = x
      break
    }
  }
  const page = { x1: 0, y1: 0, x2: right, y2: height }
  let bounds: Rect | undefined
  for (const stroke of strokesIn(ink, page).strokes) {
    if (stroke.count < DEFAULT_INK.minStroke || stroke.x1 === 0 || stroke.y1 === 0 || stroke.x2 === right || stroke.y2 === height) continue
    bounds = bounds
      ? { x1: Math.min(bounds.x1, stroke.x1), y1: Math.min(bounds.y1, stroke.y1), x2: Math.max(bounds.x2, stroke.x2), y2: Math.max(bounds.y2, stroke.y2) }
      : { x1: stroke.x1, y1: stroke.y1, x2: stroke.x2, y2: stroke.y2 }
  }
  return bounds
}

/**
 * The strokes in \`region\`: each run of ink pixels 8-connected to one another
 * (within the region), with its bounds in page pixels and its size. \`id\` maps
 * a page pixel to its stroke's index, or -1 for paper or outside the region.
 */
function strokesIn(ink: InkMap, region: Rect) {
  const rw = region.x2 - region.x1
  const rh = region.y2 - region.y1
  const ids = new Int32Array(rw * rh).fill(-1)
  const strokes: (Rect & { count: number })[] = []
  const stack: number[] = []
  const isInk = (sx: number, sy: number) => ink.mask[(region.y1 + sy) * ink.width + region.x1 + sx] === 1
  for (let sy = 0; sy < rh; sy++)
    for (let sx = 0; sx < rw; sx++) {
      const start = sy * rw + sx
      if (ids[start]! >= 0 || !isInk(sx, sy)) continue
      const id = strokes.length
      const stroke = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity, count: 0 }
      strokes.push(stroke)
      ids[start] = id
      stack.push(start)
      while (stack.length) {
        const p = stack.pop()!
        const px = p % rw
        const py = (p - px) / rw
        stroke.count++
        stroke.x1 = Math.min(stroke.x1, region.x1 + px)
        stroke.y1 = Math.min(stroke.y1, region.y1 + py)
        stroke.x2 = Math.max(stroke.x2, region.x1 + px + 1)
        stroke.y2 = Math.max(stroke.y2, region.y1 + py + 1)
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx
            const ny = py + dy
            if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue
            const n = ny * rw + nx
            if (ids[n]! >= 0 || !isInk(nx, ny)) continue
            ids[n] = id
            stack.push(n)
          }
      }
    }
  const id = (x: number, y: number) =>
    x < region.x1 || y < region.y1 || x >= region.x2 || y >= region.y2 ? -1 : ids[(y - region.y1) * rw + x - region.x1]!
  return { strokes, id }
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

/**
 * Whether a line of writing crosses the band between `y1` and `y2` from `x1` to `x2`: a strip of a few rows
 * with ink across a good part of the width. A ruled margin line or a speck crossing the band does not count.
 */
function writingBetween(ink: InkMap, x1: number, x2: number, y1: number, y2: number) {
  const strip = 4
  const enough = Math.max(24, (x2 - x1) * 0.03) * strip
  for (let y = y1; y + strip <= y2; y += strip) if (inkIn(ink, { x1, y1: y, x2, y2: y + strip }) > enough) return true
  return false
}

/**
 * The bottom of the lowest line of writing between columns `x1` and `x2`, at or below `from`; `from`
 * when there is none. Rows with a little ink a few rows apart are one line (a thin pen leaves gaps);
 * a band only a few rows tall (a printed frame, a ruled line) is not writing.
 */
export function lowestWriting(ink: InkMap, x1: number, x2: number, from: number) {
  const enough = Math.max(3, (x2 - x1) * 0.004)
  const tall = Math.max(6, Math.round(ink.height * 0.012))
  const join = Math.max(3, Math.round(ink.height * 0.015))
  let lowest = from
  let start = -1
  let last = -1
  for (let y = Math.max(0, Math.round(from)); y <= ink.height; y++) {
    const inked = y < ink.height && inkIn(ink, { x1, y1: y, x2, y2: y + 1 }) >= enough
    if (inked) {
      if (start < 0) start = y
      last = y
    } else if (start >= 0 && (y - last > join || y === ink.height)) {
      if (last + 1 - start >= tall) lowest = last + 1
      start = -1
    }
  }
  return lowest
}

/**
 * Finds blank paper for the next line of working: below `target` (the
 * student's last line), starting from its left edge, the way a teacher writes
 * the missing step under where the student stopped. Nearer the line and
 * nearer its left edge is better; writing and red marks are avoided as in
 * `blankSpot`. Falls back to `blankSpot` when there is no room below.
 */
export function nextLineSpot(ink: InkMap, target: Rect, size: { w: number; h: number }, taken: readonly Rect[] = [], gap = 8): { box: Rect; cost: number } {
  const pad = 4
  const candidates: Rect[] = []
  const sx = Math.max(8, Math.round(size.w / 6))
  const sy = Math.max(6, Math.round(size.h / 4))
  const left = Math.max(pad, target.x1 - size.w * 0.25)
  const near = target.y2 + ink.height * 0.4
  for (let y = target.y2 + gap / 2; y + size.h <= ink.height - pad; y += sy) {
    for (let x = left; x + size.w <= Math.min(ink.width - pad, Math.max(target.x2, left + size.w) + sx); x += sx) {
      const c = { x1: Math.round(x), y1: Math.round(y), x2: Math.round(x) + size.w, y2: Math.round(y) + size.h }
      // Further down, only where blank paper runs from the last line to the spot: past other writing it would read as that writing's.
      if (c.y2 > near && writingBetween(ink, c.x1, c.x2, target.y2 + gap / 2, c.y1)) continue
      candidates.push(c)
    }
  }
  if (!candidates.length) return blankSpot(ink, target, size, taken, gap)
  const cost = (c: Rect) =>
    inkIn(ink, c) * INK_COST + offIn(ink, c) * OFF_COST + overlapArea(c, taken) * TAKEN_COST + (c.y1 - target.y2) * 1.5 + Math.abs(c.x1 - target.x1) * 0.5
  let best = candidates[0]!
  let bestCost = cost(best)
  for (const c of candidates) {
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
/** Writing under a score, per pixel: a number may sit over a little of it. */
const SCORE_INK_COST = INK_COST / 4

/**
 * Finds a spot for a part's score where it plainly belongs to that part:
 * beside the part's first line on the left, else in the free space just under
 * its last line, else beside a lower line. Above the part is the last resort,
 * since a number there reads as the previous part's. A number may sit over a
 * little writing, as a teacher's does, so writing under it costs less than under
 * a comment. Under or above the part, clear paper around the number counts as
 * well, so open space wins over a tight gap between lines; beside the part's
 * first line, the writing above and below it does not matter.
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
  // Beside the part beats under it: the part's top may be its question number, with its first line of
  // working lower down. Lower down the side costs a little more, all of it less than going under the part.
  for (const dy of [gap, gap + size.h / 2]) for (const x of [part.x1, ...left]) push(x, part.y2 + dy, 60, true)
  const side = Math.max(1, part.y2 - size.h - part.y1)
  for (let y = part.y1 + step; y <= part.y2 - size.h; y += step) for (const x of left) push(x, y, 15 + (40 * (y - part.y1)) / side)
  for (const x of [part.x1, ...left]) push(x, part.y1 - gap - size.h, 90, true)
  if (!options.length) return clip({ x1: pad, y1: part.y1, x2: pad + size.w, y2: part.y1 + size.h }, ink.width, ink.height)
  const cost = ({ box: c, bias, inLine }: (typeof options)[number]) => {
    const around = clip({ x1: c.x1 - gap / 2, y1: c.y1 - size.h / 2, x2: c.x2 + size.w * 2, y2: c.y2 + size.h / 2 }, ink.width, ink.height)
    const crowd = inLine ? (inkIn(ink, around) - inkIn(ink, c)) * CROWD_COST : 0
    const cy = (c.y1 + c.y2) / 2
    const misleading = others.some((o) => cy >= o.y1 && cy <= o.y2) ? size.w * size.h * INK_COST * 0.5 : 0
    return inkIn(ink, c) * SCORE_INK_COST + offIn(ink, c) * OFF_COST + crowd + overlapArea(c, taken) * TAKEN_COST + misleading + bias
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
