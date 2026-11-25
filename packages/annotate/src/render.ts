import { blankSpot, inkIn, overlapArea, scoreSpot, snapToInk, type InkMap } from "./ink"
import { bounds, crossStrokes, ink, ovalStroke, scoreLineStrokes, seeded, seedOf, strikeStroke, tickStrokes, underlineStroke, type ScoreLine, type Stroke } from "./pen"
import { toPx, type Ctx2D, type Mark, type Rect } from "./types"

const RED = "rgb(214, 28, 28)"

const SNAPPED = new Set<Mark["kind"]>(["underline", "circle", "tick", "cross"])

/** A mark placed in pixels, ready to draw. */
export interface PlacedMark {
  mark: Mark
  /** Where the mark goes: snapped to ink, or the solver's box. */
  box: Rect
  snapped: boolean
  /** Where the text goes, for comment and score. */
  textBox?: Rect
  /** How many ink pixels `textBox` covers (0 = clean blank paper). */
  textInk?: number
  /** The text as drawn: one line for a score, wrapped lines for a comment. */
  lines?: string[]
  /** The pen strokes, for every mark that is not text. */
  strokes?: Stroke[]
}

export interface PlaceOptions {
  /** Tighten boxes to the student's ink (A/B flag). */
  snap: boolean
  /** Underline every score this way (for comparing styles); a mix when unset. */
  scoreLine?: ScoreLine
}

/** Marking rule: whole numbers get two digits (01, 02); fractions stay as they are (0.5, 1.5). */
export function formatMark(value: number) {
  const text = String(+value.toFixed(2))
  return Number.isInteger(value) ? text.padStart(2, "0") : text
}

export function textOf(mark: Mark) {
  if (mark.kind !== "score") return mark.text ?? ""
  const value = Number(mark.text)
  return Number.isFinite(value) ? formatMark(value) : (mark.text ?? "")
}

/**
 * How big red ink is drawn on this page, as a multiple of its size on an
 * 800-px-wide page. Pages are shown at the width of their frame, so marks scale
 * with the width; a short strip (a line or two of writing) has little blank
 * paper, so its marks are drawn up to a quarter smaller still.
 */
export function inkScale(width: number, height: number) {
  const short = Math.min(1, Math.max(0.75, height / width / 0.4))
  return (width / 800) * short
}

const fontSize = (k: number) => Math.max(8, Math.round(22 * k))
const lineHeight = (k: number) => Math.round(fontSize(k) * 1.3)
/** Space between a text box's edge and its text. */
const textPad = (k: number) => Math.max(2, Math.round(4 * k))

/**
 * Latin text and digits use the first family; Bangla falls through to a
 * Bengali font; superscript charges and the like (⁺ ⁻ ²) to Segoe UI or DejaVu.
 */
export function fontFor(k: number) {
  return `bold ${fontSize(k)}px Arial, "Noto Sans Bengali", "Nirmala UI", Vrinda, "Segoe UI", "DejaVu Sans", sans-serif`
}

/** Comments wider than this share of the page wrap onto more lines. */
const COMMENT_MAX_WIDTH = 0.4

/** Breaks `text` at spaces into lines no wider than `max` pixels (a longer single word keeps its own line). */
export function wrapText(ctx: Pick<Ctx2D, "measureText">, text: string, max: number): string[] {
  const lines: string[] = []
  let line = ""
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word
    if (line && ctx.measureText(next).width > max) {
      lines.push(line)
      line = word
    } else line = next
  }
  if (line) lines.push(line)
  return lines
}

/** Comment wrap widths tried, as shares of the page width: the one that finds the cleanest spot wins. */
const COMMENT_WIDTHS = [COMMENT_MAX_WIDTH, 0.28, 0.55]

const penWidth = (k: number) => Math.max(1, 2.5 * k)

/** Shifts strokes minimally so they stay inside the page bounds (no clipped ticks/ovals at edges). */
function clampStrokes(strokes: Stroke[], width: number, height: number, pad: number): Stroke[] {
  if (!strokes.length) return strokes
  const b = bounds(strokes)
  let dx = 0
  let dy = 0
  if (b.x2 > width - pad) dx = width - pad - b.x2
  if (b.x1 + dx < pad) dx = pad - b.x1
  if (b.y2 > height - pad) dy = height - pad - b.y2
  if (b.y1 + dy < pad) dy = pad - b.y1
  if (dx === 0 && dy === 0) return strokes
  return strokes.map((s) => s.map(([x, y, p]) => [x + dx, y + dy, p]))
}

/** The pen strokes for a non-text mark, in pixels. Seeded from its box, so the same marks draw the same way. */
function strokesFor(mark: Mark, box: Rect, k: number, width: number, height: number): Stroke[] {
  const pen = penWidth(k)
  const rand = seeded(seedOf(box, mark.kind.length))
  const w = box.x2 - box.x1
  const h = box.y2 - box.y1
  const cy = (box.y1 + box.y2) / 2
  const pad = Math.ceil(pen * 2)
  let raw: Stroke[]
  switch (mark.kind) {
    case "underline":
      raw = underlineStroke(box.x1, box.x2, Math.min(box.y2 + pen * 1.5, height - pad), rand)
      break
    case "circle": {
      // Single words use a √2 ellipse so all corners stay inside; wide phrases
      // use a gentler superellipse (in ovalStroke) so ends don't flare into adjacent words.
      const wide = w > h * 2.2
      const rx = (w / 2) * (wide ? 1.16 : Math.SQRT2) + pen
      const ry = (h / 2) * (wide ? 1.32 : Math.SQRT2) + pen
      raw = ovalStroke((box.x1 + box.x2) / 2, cy, rx, ry, rand)
      break
    }
    case "tick":
      raw = tickStrokes(Math.min(Math.max(h * 1.1, 22 * k), 46 * k), { left: box.x2 + pen * 2, cy }, rand)
      break
    case "correct": {
      // The whole part is right: one large tick across its middle.
      const size = Math.min(Math.max(Math.min(w, h) * 0.55, 44 * k), 160 * k)
      raw = tickStrokes(size, { cx: (box.x1 + box.x2) / 2, cy }, rand)
      break
    }
    case "strike":
      // Struck through in one stroke: the answer earns nothing (see rules.ts).
      raw = strikeStroke(box, rand)
      break
    case "cross":
      raw = crossStrokes(Math.min(Math.max(h, 18 * k), 40 * k) * 0.75, box.x2 + pen * 2, cy, rand)
      break
    default:
      return []
  }
  return clampStrokes(raw, width, height, pad)
}

/** A tick or cross may cover this share of another red mark before it steps aside. */
const OVERLAP_OK = 0.15

/**
 * Moves a tick or cross the least distance that keeps it off other red
 * marks: a slight touch is fine, a tick drawn through an oval is not.
 */
function stepAside(strokes: Stroke[], taken: readonly Rect[]): Stroke[] {
  const b = bounds(strokes)
  const area = Math.max(1, (b.x2 - b.x1) * (b.y2 - b.y1))
  const covered = (dx: number, dy: number) =>
    overlapArea({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy }, taken) / area
  if (covered(0, 0) <= OVERLAP_OK) return strokes
  const s = Math.max(6, (b.x2 - b.x1) * 0.5)
  let best = { dx: 0, dy: 0, cost: Infinity }
  for (const kx of [0, -1, -2, -3, 1, 2, 3]) {
    for (const ky of [0, -1, 1, -2, 2, -3, 3]) {
      const dx = kx * s
      const dy = ky * s
      // Overlap beyond the allowance dominates; then the shorter move. Left (back onto
      // the ticked word) is preferred to right, which would point past the other mark.
      const cost = Math.max(0, covered(dx, dy) - OVERLAP_OK) * 100 + Math.abs(kx) * (kx < 0 ? 3 : 5) + Math.abs(ky) * 4
      if (cost < best.cost) best = { dx, dy, cost }
    }
  }
  return best.dx || best.dy ? strokes.map((stroke) => stroke.map(([x, y, p]) => [x + best.dx, y + best.dy, p])) : strokes
}

/**
 * Turns the solver's grid-unit marks into pixel geometry on the upright page.
 * Strokes are placed first; then scores, then comments, each avoiding the
 * student's writing and every red mark already placed.
 */
export function placeMarks(ctx: Ctx2D, ink: InkMap, marks: readonly Mark[], options: PlaceOptions): PlacedMark[] {
  const { width, height } = ink
  // Search distance for snapping: half a grid cell (5 units) of the shorter side.
  const margin = Math.round(0.05 * Math.min(width, height))
  const k = inkScale(width, height)
  const pen = penWidth(k)
  const gap = Math.max(3, Math.round(7 * k))
  const placed = marks.map((mark): PlacedMark => {
    const target = toPx(mark.box, width, height)
    // Marks about a whole part (correct, strike, score) or placed in blank space (comment) are not snapped.
    const { box, snapped } =
      options.snap && SNAPPED.has(mark.kind) ? snapToInk(ink, target, margin) : { box: target, snapped: false }
    return { mark, box, snapped }
  })
  // What red ink already covers, padded by the pen.
  const taken: Rect[] = []
  const take = (strokes: Stroke[]) => {
    const b = bounds(strokes)
    taken.push({ x1: b.x1 - pen * 2, y1: b.y1 - pen * 2, x2: b.x2 + pen * 2, y2: b.y2 + pen * 2 })
  }
  // Strokes tied to a word or part first; then ticks and crosses, which may step aside.
  const movable = (p: PlacedMark) => p.mark.kind === "tick" || p.mark.kind === "cross"
  for (const p of [...placed.filter((p) => !movable(p)), ...placed.filter(movable)]) {
    let strokes = strokesFor(p.mark, p.box, k, width, height)
    if (!strokes.length) continue
    if (movable(p)) strokes = clampStrokes(stepAside(strokes, taken), width, height, Math.ceil(pen * 2))
    p.strokes = strokes
    take(strokes)
  }
  ctx.save()
  ctx.font = fontFor(k)
  const measure = (lines: string[]) => ({
    w: Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + textPad(k) * 2,
    h: lines.length * lineHeight(k) + textPad(k) * 2,
  })
  // A part's score goes on its left, or under it; never level with another part.
  const scores = placed.filter((p) => p.mark.kind === "score")
  for (const p of scores) {
    p.lines = [textOf(p.mark)]
    const others = scores.filter((o) => o !== p).map((o) => o.box)
    // Room under the number for the line drawn beneath it.
    const size = measure(p.lines)
    p.textBox = scoreSpot(ink, p.box, { w: size.w, h: size.h + Math.round(fontSize(k) * 0.3) }, taken, gap, others)
    p.textInk = inkIn(ink, p.textBox)
    const x = p.textBox.x1 + textPad(k)
    const textWidth = ctx.measureText(p.lines[0]!).width
    const y = p.textBox.y1 + textPad(k) + lineHeight(k) * 0.5 + fontSize(k) * 0.62
    p.strokes = scoreLineStrokes(x - fontSize(k) * 0.1, x + textWidth + fontSize(k) * 0.25, y, fontSize(k), seeded(seedOf(p.textBox, 7)), options.scoreLine)
    taken.push(p.textBox)
  }
  // A comment goes to blank paper next to its target, wrapped to whichever width fits best.
  for (const p of placed.filter((p) => p.mark.kind === "comment")) {
    const text = textOf(p.mark)
    let best: { lines: string[]; spot: { box: Rect; cost: number } } | null = null
    for (const share of COMMENT_WIDTHS) {
      const lines = wrapText(ctx, text, width * share)
      const spot = blankSpot(ink, p.box, measure(lines), taken, gap)
      if (!best || spot.cost < best.spot.cost) best = { lines, spot }
    }
    p.lines = best!.lines
    p.textBox = best!.spot.box
    p.textInk = inkIn(ink, p.textBox)
    taken.push(p.textBox)
  }
  ctx.restore()
  return placed
}

/** Draws placed marks in red pen on a canvas that already holds the upright page. */
export function drawMarks(ctx: Ctx2D, placed: readonly PlacedMark[]) {
  const k = inkScale(ctx.canvas.width, ctx.canvas.height)
  const pen = penWidth(k)
  const pad = textPad(k)
  ctx.save()
  ctx.fillStyle = RED
  ctx.font = fontFor(k)
  ctx.textBaseline = "middle"
  ctx.textAlign = "left"
  const step = lineHeight(k)
  for (const { mark, strokes, textBox, lines } of placed) {
    // Pen size at full pressure is ~1.5× this: strokes about as heavy as the bold digits, a large tick a bit heavier.
    if (strokes) ink(ctx, strokes, pen * (mark.kind === "correct" || mark.kind === "strike" ? 1.45 : 1.05))
    if (textBox) (lines ?? [textOf(mark)]).forEach((line, i) => ctx.fillText(line, textBox.x1 + pad, textBox.y1 + pad + step * (i + 0.5)))
  }
  ctx.restore()
}
