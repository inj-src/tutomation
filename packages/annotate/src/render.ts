import { blankSpot, inkIn, leftSpot, snapToInk, type InkMap } from "./ink"
import { bounds, crossStrokes, ink, ovalStroke, seeded, seedOf, tickStrokes, underlineStroke, type Stroke } from "./pen"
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

const fontSize = (width: number) => Math.round(Math.max(16, width / 36))
const lineHeight = (width: number) => Math.round(fontSize(width) * 1.3)

/**
 * Latin text and digits use the first family; Bangla falls through to a
 * Bengali font; superscript charges and the like (⁺ ⁻ ²) to Segoe UI or DejaVu.
 */
export function fontFor(width: number) {
  return `bold ${fontSize(width)}px Arial, "Noto Sans Bengali", "Nirmala UI", Vrinda, "Segoe UI", "DejaVu Sans", sans-serif`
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

const penWidth = (width: number) => Math.max(2, width / 320)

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
function strokesFor(mark: Mark, box: Rect, pen: number, width: number, height: number): Stroke[] {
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
      raw = tickStrokes(Math.min(Math.max(h * 1.1, 22), 46), { left: box.x2 + pen * 2, cy }, rand)
      break
    case "correct": {
      // The whole part is right: one large tick across its middle.
      const size = Math.min(Math.max(Math.min(w, h) * 0.55, 44), 160)
      raw = tickStrokes(size, { cx: (box.x1 + box.x2) / 2, cy }, rand)
      break
    }
    case "cross":
      raw = crossStrokes(Math.min(Math.max(h, 18), 40) * 0.75, box.x2 + pen * 2, cy, rand)
      break
    default:
      return []
  }
  return clampStrokes(raw, width, height, pad)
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
  const pen = penWidth(width)
  const placed = marks.map((mark): PlacedMark => {
    const target = toPx(mark.box, width, height)
    // Marks about a whole part (correct, score) or placed in blank space (comment) are not snapped.
    const { box, snapped } =
      options.snap && SNAPPED.has(mark.kind) ? snapToInk(ink, target, margin) : { box: target, snapped: false }
    const strokes = strokesFor(mark, box, pen, width, height)
    return { mark, box, snapped, ...(strokes.length ? { strokes } : {}) }
  })
  // What red ink already covers, padded by the pen.
  const taken: Rect[] = placed.flatMap((p) => {
    if (!p.strokes) return []
    const b = bounds(p.strokes)
    return [{ x1: b.x1 - pen * 2, y1: b.y1 - pen * 2, x2: b.x2 + pen * 2, y2: b.y2 + pen * 2 }]
  })
  ctx.save()
  ctx.font = fontFor(width)
  const measure = (lines: string[]) => ({
    w: Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + 8,
    h: lines.length * lineHeight(width) + 8,
  })
  // A part's score goes on its left.
  for (const p of placed.filter((p) => p.mark.kind === "score")) {
    p.lines = [textOf(p.mark)]
    p.textBox = leftSpot(ink, p.box, measure(p.lines), taken)
    p.textInk = inkIn(ink, p.textBox)
    taken.push(p.textBox)
  }
  // A comment goes to blank paper next to its target, wrapped to whichever width fits best.
  for (const p of placed.filter((p) => p.mark.kind === "comment")) {
    const text = textOf(p.mark)
    let best: { lines: string[]; spot: { box: Rect; cost: number } } | null = null
    for (const share of COMMENT_WIDTHS) {
      const lines = wrapText(ctx, text, width * share)
      const spot = blankSpot(ink, p.box, measure(lines), taken)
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
  const width = ctx.canvas.width
  const pen = penWidth(width)
  ctx.save()
  ctx.fillStyle = RED
  ctx.font = fontFor(width)
  ctx.textBaseline = "middle"
  ctx.textAlign = "left"
  const step = lineHeight(width)
  for (const { mark, strokes, textBox, lines } of placed) {
    // Pen size at full pressure is ~1.5× this: strokes about as heavy as the bold digits, a large tick a bit heavier.
    if (strokes) ink(ctx, strokes, pen * (mark.kind === "correct" ? 1.45 : 1.05))
    if (textBox) (lines ?? [textOf(mark)]).forEach((line, i) => ctx.fillText(line, textBox.x1 + 4, textBox.y1 + 4 + step * (i + 0.5)))
  }
  ctx.restore()
}
