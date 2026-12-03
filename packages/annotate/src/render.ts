import { baselines, blankSpot, inkIn, lowestWriting, nextLineSpot, offIn, overlapArea, paperNear, scoreSpot, snapToInk, type InkMap, type Path } from "./ink"
import { bounds, crossStrokes, ink, ovalStroke, scoreLineStrokes, seeded, seedOf, strikeStroke, tickStrokes, underlineStroke, type OvalStyle, type PenPoint, type ScoreLine, type Stroke } from "./pen"
import { drawText, layoutText, plainLines, type TextLayout } from "./comment-text"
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
  /** Text size as a share of the page's normal size: a comment shrinks a little before it covers writing. */
  textScale?: number
  /** The paper's colour, when the text has to cross writing or background: each letter is outlined in it so it stays readable. */
  outline?: string
  /** A comment's text laid out, maths typeset. */
  layout?: TextLayout
  /**
   * For a comment with no clean paper beside its writing: its place (1, 2, ...) among the comments
   * written in the white space added below the page, which is simply more paper.
   */
  extended?: number
}

export interface PlaceOptions {
  /** Tighten boxes to the student's ink (A/B flag). */
  snap: boolean
  /** Underline every score this way (for comparing styles); a mix when unset. */
  scoreLine?: ScoreLine
  /** Ring every circled word this way (for comparing styles); a mix when unset. */
  oval?: OvalStyle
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

/** A score is written larger than a comment, and its line under it with it, so it stands out as the grade. */
const SCORE_SCALE = 1.3

/** Comments wider than this share of the page wrap onto more lines. */
const COMMENT_MAX_WIDTH = 0.4

/** Breaks `text` at spaces into lines no wider than `max` pixels (a longer single word keeps its own line). */
export function wrapText(ctx: Pick<Ctx2D, "measureText">, text: string, max: number): string[] {
  const lines: string[] = []
  // The solver's own line breaks stay (one step of working per line); only a line too wide is wrapped.
  for (const paragraph of text.split("\n")) {
    let line = ""
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (line && ctx.measureText(next).width > max) {
        lines.push(line)
        line = word
      } else line = next
    }
    if (line) lines.push(line)
  }
  return lines
}

/** Comment wrap widths tried, as shares of the page width: the one that finds the cleanest spot wins. The narrowest fits a side margin. */
const COMMENT_WIDTHS = [COMMENT_MAX_WIDTH, 0.28, 0.55, 0.2]

/** Text sizes a comment may take: smaller only when no clean spot fits the normal size. */
const COMMENT_SCALES = [1, 0.85]
/** What shrinking costs, in the units of `blankSpot`: worth it to keep about 40 more pixels of writing clear. */
const SHRINK_COST = 400

/**
 * Share of a text box covered by the student's writing or background. Above
 * `CROWDED`, the text sits on writing and is hard to read even outlined: the
 * solver is asked to shorten it (see solver.ts).
 */
export const coverage = (ink: InkMap, box: Rect) => {
  const area = Math.max(1, (box.x2 - box.x1) * (box.y2 - box.y1))
  return (inkIn(ink, box) + offIn(ink, box)) / area
}
export const CROWDED = 0.025
/** Text crossing less than this share of writing is left as it is: an outline there would only show as a faint rim. */
const OUTLINED = 0.005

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

/** An underline longer than this share of the page is sometimes drawn in two strokes, the pen lifted midway. */
const LIFT_LENGTH = 0.33

/** The part of a left-to-right path between \`xa\` and \`xb\`, its ends interpolated. */
function cutPath(path: Path, xa: number, xb: number): Path {
  const yAt = (x: number) => {
    const i = Math.max(1, path.findIndex(([px]) => px >= x))
    const [ax, ay] = path[i - 1]!
    const [bx, by] = path[Math.min(i, path.length - 1)]!
    return bx === ax ? ay : ay + ((by - ay) * (x - ax)) / (bx - ax)
  }
  return [[xa, yAt(xa)], ...path.filter(([x]) => x > xa && x < xb), [xb, yAt(xb)]]
}

/** How many pixels of writing the centre lines of \`strokes\` pass over, sampled every pixel. */
function inkUnder(ink: InkMap, strokes: readonly Stroke[]): number {
  let n = 0
  for (const stroke of strokes)
    for (let i = 1; i < stroke.length; i++) {
      const [ax, ay] = stroke[i - 1]!
      const [bx, by] = stroke[i]!
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay)))
      for (let k = 0; k < steps; k++) {
        const x = Math.round(ax + ((bx - ax) * k) / steps)
        const y = Math.round(ay + ((by - ay) * k) / steps)
        if (x >= 0 && y >= 0 && x < ink.width && y < ink.height) n += ink.mask[y * ink.width + x]!
      }
    }
  return n
}

/** The pen strokes for a non-text mark, in pixels. Seeded from its box, so the same marks draw the same way. */
function strokesFor(mark: Mark, box: Rect, k: number, ink: InkMap, oval?: OvalStyle, target: Rect = box): Stroke[] {
  const { width, height } = ink
  const pen = penWidth(k)
  const rand = seeded(seedOf(box, mark.kind.length))
  const w = box.x2 - box.x1
  const h = box.y2 - box.y1
  const cy = (box.y1 + box.y2) / 2
  const pad = Math.ceil(pen * 2)
  let raw: Stroke[]
  switch (mark.kind) {
    case "underline": {
      // Under each line of writing in the box, along its tilt and the gap below it; broken at wide gaps,
      // where the next line touches, and between lines.
      const inside = (path: Path): Path => path.map(([x, y]) => [x, Math.min(y, height - pad)])
      raw = baselines(ink, box, target, pen * 1.5).flatMap((whole) => {
        const path = inside(whole)
        const [x1] = path[0]!
        const [x2] = path.at(-1)!
        let pieces = [path]
        if (x2 - x1 >= width * LIFT_LENGTH && rand() >= 0.6) {
          // The pen lifts once along a long line: two strokes meeting near the middle, barely overlapping.
          const mx = x1 + (x2 - x1) * (0.45 + rand() * 0.15)
          const gap = (x2 - x1) * (rand() * 0.03 - 0.01)
          pieces = [cutPath(path, x1, mx - gap / 2), cutPath(path, mx + gap / 2, x2)]
        }
        return pieces.flatMap((piece) => {
          const drawn = underlineStroke(piece, rand, pen)
          // Last check: the hand's wobble must not carry the pen into writing the path itself keeps clear of.
          return inkUnder(ink, drawn) > inkUnder(ink, [piece.map(([x, y]): PenPoint => [x, y, 1])]) + 2 ? underlineStroke(piece, rand, 0) : drawn
        })
      })
      break
    }
    case "circle": {
      // Single words use a √2 ellipse so all corners stay inside; wide phrases
      // use a gentler superellipse (in ovalStroke) so ends don't flare into adjacent words.
      const wide = w > h * 2.2
      const rx = (w / 2) * (wide ? 1.16 : Math.SQRT2) + pen
      const ry = (h / 2) * (wide ? 1.32 : Math.SQRT2) + pen
      raw = ovalStroke((box.x1 + box.x2) / 2, cy, rx, ry, rand, oval)
      break
    }
    case "tick": {
      // Over several lines, the portion ends where its last line of writing ends, not at the box's right edge
      // (a two-line box as wide as the page put the tick out at the margin, beside nothing).
      const last = h > TICK_ONE_LINE * k ? baselines(ink, box, target).at(-1)?.at(-1) : undefined
      // A teacher's tick: about two lines tall, mostly drawn over the end of the writing it ticks.
      const into = tickInto(rand)
      if (last) {
        const size = TICK_LINE * k
        raw = tickStrokes(size, { left: last[0] - size * into, cy: last[1] - size * 0.6 }, rand)
      } else {
        const size = Math.min(Math.max(h * 2, 45 * k), 80 * k)
        raw = tickStrokes(size, { left: box.x2 - size * into, cy }, rand)
      }
      break
    }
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

/** A tick box taller than this (in px on an 800-px-wide page) spans more than one line of writing. */
const TICK_ONE_LINE = 60
/** A tick's size at the end of a line of writing, as on a line about 32 px tall: about two lines. */
const TICK_LINE = 60
/**
 * How far a tick starts back over the writing it ticks, as a share of its size: as a teacher's hand does,
 * most ticks are drawn well over the last letters, and some only touch the end of the line.
 */
const tickInto = (rand: () => number) => (rand() < 0.8 ? 0.4 + rand() * 0.4 : 0.05 + rand() * 0.1)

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
  // Ticks step aside only from the red strokes themselves, so one ending a line can sit between an
  // underline's two lines; text keeps clear of the whole mark.
  const inked: Rect[] = []
  const padded = (strokes: Stroke[]) => {
    const b = bounds(strokes)
    return { x1: b.x1 - pen * 2, y1: b.y1 - pen * 2, x2: b.x2 + pen * 2, y2: b.y2 + pen * 2 }
  }
  const take = (strokes: Stroke[]) => {
    taken.push(padded(strokes))
    inked.push(...strokes.map((stroke) => padded([stroke])))
  }
  // Strokes tied to a word or part first; then ticks and crosses, which may step aside.
  const movable = (p: PlacedMark) => p.mark.kind === "tick" || p.mark.kind === "cross"
  for (const p of [...placed.filter((p) => !movable(p)), ...placed.filter(movable)]) {
    let strokes = strokesFor(p.mark, p.box, k, ink, options.oval, toPx(p.mark.box, width, height))
    if (!strokes.length) continue
    if (movable(p)) strokes = clampStrokes(stepAside(strokes, inked), width, height, Math.ceil(pen * 2))
    p.strokes = strokes
    take(strokes)
  }
  ctx.save()
  ctx.font = fontFor(k)
  const measure = (lines: string[], kk = k) => ({
    w: Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + textPad(kk) * 2,
    h: lines.length * lineHeight(kk) + textPad(kk) * 2,
  })
  // Outlined in the paper's colour right there (light changes across a photo), only where the text really crosses writing.
  const outlineIf = (box: Rect) => (coverage(ink, box) > OUTLINED ? `rgb(${paperNear(ink, box).join(", ")})` : undefined)
  // A part's score goes on its left, or under it; never level with another part.
  const scores = placed.filter((p) => p.mark.kind === "score")
  const ks = k * SCORE_SCALE
  ctx.font = fontFor(ks)
  for (const p of scores) {
    p.lines = [textOf(p.mark)]
    p.textScale = SCORE_SCALE
    const others = scores.filter((o) => o !== p).map((o) => o.box)
    // Room under the number for the line drawn beneath it.
    const size = measure(p.lines, ks)
    p.textBox = scoreSpot(ink, p.box, { w: size.w, h: size.h + Math.round(fontSize(ks) * 0.3) }, taken, gap, others, Math.max(4, Math.round(fontSize(ks) * 0.5)))
    p.textInk = inkIn(ink, p.textBox)
    p.outline = outlineIf(p.textBox)
    const x = p.textBox.x1 + textPad(ks)
    const textWidth = ctx.measureText(p.lines[0]!).width
    const y = p.textBox.y1 + textPad(ks) + lineHeight(ks) * 0.5 + fontSize(ks) * 0.62
    // Picked by the page's writing as well as the spot: scores sit in much the same place on every script,
    // and the line under them should still vary from script to script.
    const variety = seeded(seedOf(p.textBox, 7 ^ inkIn(ink, { x1: 0, y1: 0, x2: width, y2: height })))
    p.strokes = scoreLineStrokes(x - fontSize(ks) * 0.1, x + textWidth + fontSize(ks) * 0.25, y, fontSize(ks), variety, options.scoreLine)
    // Half a line of clear paper round a score, so two scores never stack into one another.
    const room = lineHeight(ks) / 2
    taken.push({ x1: p.textBox.x1 - room, y1: p.textBox.y1 - room, x2: p.textBox.x2 + room, y2: p.textBox.y2 + room })
  }
  ctx.font = fontFor(k)
  // Under the lowest writing across the comment's columns, placed as the added space below the page
  // would place it, and slid down past red marks: null when no clean spot fits before the page ends.
  const footSpot = (p: PlacedMark, size: { w: number; h: number }): Rect | null => {
    const edge = Math.round(width * 0.03)
    const want = p.mark.next ? p.box.x1 : (p.box.x1 + p.box.x2) / 2 - size.w / 2
    const x = Math.round(Math.max(edge, Math.min(width - edge - size.w, want)))
    const step = Math.max(4, Math.round(size.h / 4))
    for (let y = lowestWriting(ink, x, x + size.w, p.box.y2) + gap; y + size.h <= height - edge; y += step) {
      const box = { x1: x, y1: Math.round(y), x2: x + size.w, y2: Math.round(y) + size.h }
      // Clean paper only: text here should not need an outline, as on the white space it replaces.
      if (overlapArea(box, taken) === 0 && coverage(ink, box) <= OUTLINED) return box
    }
    return null
  }
  // A comment goes to blank paper next to its target, wrapped to whichever width fits best.
  const extended: PlacedMark[] = []
  for (const p of placed.filter((p) => p.mark.kind === "comment")) {
    const text = textOf(p.mark)
    let best: { layout: TextLayout; scale: number; box: Rect; cost: number } | null = null
    for (const scale of COMMENT_SCALES) {
      // The smaller size is tried only when the normal one found no clean paper.
      if (best && inkIn(ink, best.box) + offIn(ink, best.box) === 0) break
      ctx.font = fontFor(k * scale)
      // A line of working is never split: it wraps only when wider than nearly the whole page.
      for (const share of p.mark.next ? [0.9] : COMMENT_WIDTHS) {
        const layout = layoutText(ctx, text, fontSize(k * scale), width * share, width * 0.9)
        const pad = textPad(k * scale)
        const size = { w: layout.width + pad * 2, h: layout.height + pad * 2 }
        const spot = (p.mark.next ? nextLineSpot : blankSpot)(ink, p.box, size, taken, gap)
        const cost = spot.cost + (scale < 1 ? SHRINK_COST : 0)
        if (!best || cost < best.cost) best = { layout, scale, box: spot.box, cost }
      }
    }
    ctx.font = fontFor(k)
    // No clean paper near its writing: the page's own blank paper under the last writing comes first,
    // where the added white space would have put it, else it goes below the page.
    if (overlapArea(best!.box, taken) > 0 || coverage(ink, best!.box) > CROWDED) {
      const layout = layoutText(ctx, text, fontSize(k), width * 0.94, width * 0.9)
      const foot = footSpot(p, { w: layout.width + textPad(k) * 2, h: layout.height + textPad(k) * 2 })
      if (!foot) {
        extended.push(p)
        continue
      }
      best = { layout, scale: 1, box: foot, cost: 0 }
    }
    p.layout = best!.layout
    p.lines = plainLines(best!.layout)
    p.textScale = best!.scale
    p.textBox = best!.box
    p.textInk = inkIn(ink, p.textBox)
    p.outline = outlineIf(p.textBox)
    taken.push(p.textBox)
  }
  // White space added below the page, as a teacher extends the page in Udvash's editor. It is simply more
  // paper: each comment goes under the column of its writing (a next step from the writing's left edge),
  // as high as it fits beside the others, in the order the writing comes on the page. No numbers or markers.
  const edge = Math.round(width * 0.03)
  const below: Rect[] = []
  const inOrder = [...extended].sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1)
  for (const [i, p] of inOrder.entries()) {
    p.extended = i + 1
    p.layout = layoutText(ctx, textOf(p.mark), fontSize(k), width * 0.94, width * 0.9)
    p.lines = plainLines(p.layout)
    p.textScale = 1
    const pad = textPad(k)
    const w = p.layout.width + pad * 2
    const h = p.layout.height + pad * 2
    const want = p.mark.next ? p.box.x1 : (p.box.x1 + p.box.x2) / 2 - w / 2
    const x = Math.round(Math.max(edge, Math.min(width - edge - w, want)))
    // The highest row in the added space where it clears every comment already there.
    const rows = [height + gap, ...below.map((b) => b.y2 + Math.round(gap / 2))].sort((a, b) => a - b)
    const y = rows.find((y) => overlapArea({ x1: x - gap, y1: y, x2: x + w + gap, y2: y + h }, below) === 0)!
    p.textBox = { x1: x, y1: y, x2: x + w, y2: y + h }
    p.textInk = 0
    below.push(p.textBox)
  }
  ctx.restore()
  return placed
}

/**
 * How much white space to add below a page of `height` for the comments
 * placed there (0 when every comment fits on the page). Its text boxes already
 * sit below the page; this is how far they reach, with a margin.
 */
export function extensionOf(placed: readonly PlacedMark[], height: number) {
  const bottom = Math.max(height, ...placed.filter((p) => p.extended && p.textBox).map((p) => p.textBox!.y2))
  return bottom > height ? Math.ceil(bottom - height + 8) : 0
}

/**
 * Draws placed marks in red pen on a canvas that already holds the upright
 * page, and white space below it when the page was extended. `page` is the
 * page's own size, before any extension: it sets how big the pen is.
 */
export function drawMarks(ctx: Ctx2D, placed: readonly PlacedMark[], page: { width: number; height: number } = ctx.canvas) {
  const k = inkScale(page.width, page.height)
  const pen = penWidth(k)
  ctx.save()
  ctx.fillStyle = RED
  ctx.font = fontFor(k)
  ctx.textBaseline = "middle"
  ctx.textAlign = "left"
  ctx.lineJoin = "round"
  for (const { mark, strokes, textBox, lines, textScale = 1, outline, layout } of placed) {
    // Pen size at full pressure is ~1.5× this: strokes about as heavy as the bold digits, a large tick a bit heavier.
    if (strokes) ink(ctx, strokes, pen * (mark.kind === "correct" || mark.kind === "strike" ? 1.45 : mark.kind === "score" ? 1.05 * SCORE_SCALE : 1.05))
    if (!textBox) continue
    const kk = k * textScale
    const pad = textPad(kk)
    ctx.font = fontFor(kk)
    if (layout) {
      drawText(ctx, layout, textBox.x1 + pad, textBox.y1 + pad, outline)
      continue
    }
    const step = lineHeight(kk)
    ;(lines ?? [textOf(mark)]).forEach((line, i) => {
      const x = textBox.x1 + pad
      const y = textBox.y1 + pad + step * (i + 0.5)
      if (outline) {
        // A thin rim of paper round each letter lifts it off the writing underneath.
        ctx.strokeStyle = outline
        ctx.lineWidth = Math.max(2, fontSize(kk) * 0.22)
        ctx.strokeText(line, x, y)
      }
      ctx.fillText(line, x, y)
    })
  }
  ctx.restore()
}
