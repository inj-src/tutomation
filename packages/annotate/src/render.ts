import { blankSpot, leftSpot, snapToInk, type InkMap } from "./ink"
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
  /** The text as drawn: one line for a score, wrapped lines for a comment. */
  lines?: string[]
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

/** Bangla comments need a font with Bengali glyphs; Latin text and digits use the first family. */
export function fontFor(width: number) {
  return `bold ${fontSize(width)}px Arial, "Noto Sans Bengali", "Nirmala UI", Vrinda, sans-serif`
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

/** Turns the solver's grid-unit marks into pixel boxes on the upright page. */
export function placeMarks(ctx: Ctx2D, ink: InkMap, marks: readonly Mark[], options: PlaceOptions): PlacedMark[] {
  const { width, height } = ink
  // Search distance for snapping: half a grid cell (5 units) of the shorter side.
  const margin = Math.round(0.05 * Math.min(width, height))
  ctx.save()
  ctx.font = fontFor(width)
  const placed = marks.map((mark): PlacedMark => {
    const target = toPx(mark.box, width, height)
    // Marks about a whole part (correct, score) or placed in blank space (comment) are not snapped.
    const { box, snapped } =
      options.snap && SNAPPED.has(mark.kind) ? snapToInk(ink, target, margin) : { box: target, snapped: false }
    if (mark.kind !== "comment" && mark.kind !== "score") return { mark, box, snapped }
    const text = textOf(mark)
    const lines = mark.kind === "comment" ? wrapText(ctx, text, width * COMMENT_MAX_WIDTH) : [text]
    const size = {
      w: Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + 8,
      h: lines.length * lineHeight(width) + 8,
    }
    // A part's score goes on its left; a comment moves to blank paper next to its target.
    const textBox = mark.kind === "score" ? leftSpot(ink, target, size) : blankSpot(ink, box, size)
    return { mark, box, snapped, textBox, lines }
  })
  ctx.restore()
  return placed
}

/** Draws placed marks in red pen on a canvas that already holds the upright page. */
export function drawMarks(ctx: Ctx2D, placed: readonly PlacedMark[]) {
  const width = ctx.canvas.width
  const pen = Math.max(2, width / 320)
  ctx.save()
  ctx.strokeStyle = RED
  ctx.fillStyle = RED
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.lineWidth = pen
  ctx.font = fontFor(width)
  ctx.textBaseline = "middle"
  ctx.textAlign = "left"
  const step = lineHeight(width)
  for (const { mark, box, textBox, lines } of placed) {
    const h = box.y2 - box.y1
    ctx.beginPath()
    switch (mark.kind) {
      case "underline": {
        const y = box.y2 + pen * 1.5
        ctx.moveTo(box.x1, y)
        ctx.quadraticCurveTo((box.x1 + box.x2) / 2, y + pen, box.x2, y - pen * 0.5)
        break
      }
      case "circle": {
        // An ellipse inscribed in the box would cut the word's corners (its start, end
        // and top stroke). Scaling the half-sizes by √2 makes it pass through the box's
        // corners, so it encloses the whole word; the pen's width keeps it off the ink.
        const rx = ((box.x2 - box.x1) / 2) * Math.SQRT2 + pen
        const ry = (h / 2) * Math.SQRT2 + pen
        ctx.ellipse((box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2, rx, ry, -0.03, 0, Math.PI * 2)
        break
      }
      case "tick": {
        const s = Math.min(Math.max(h, 18), 40)
        const x = box.x2 + pen * 2
        const y = (box.y1 + box.y2) / 2
        ctx.moveTo(x, y)
        ctx.lineTo(x + s * 0.3, y + s * 0.35)
        ctx.lineTo(x + s * 0.8, y - s * 0.45)
        break
      }
      case "correct": {
        // The whole part is right: one large tick across its middle.
        const w = box.x2 - box.x1
        const s = Math.min(Math.max(Math.min(w, h) * 0.6, 48), 180)
        const x = (box.x1 + box.x2) / 2 - s * 0.4
        const y = (box.y1 + box.y2) / 2
        ctx.lineWidth = pen * 1.6
        ctx.moveTo(x, y)
        ctx.lineTo(x + s * 0.3, y + s * 0.35)
        ctx.lineTo(x + s * 0.85, y - s * 0.5)
        ctx.stroke()
        ctx.lineWidth = pen
        continue
      }
      case "cross": {
        const s = Math.min(Math.max(h, 18), 40) * 0.7
        const x = box.x2 + pen * 2
        const y = (box.y1 + box.y2) / 2 - s / 2
        ctx.moveTo(x, y)
        ctx.lineTo(x + s, y + s)
        ctx.moveTo(x + s, y)
        ctx.lineTo(x, y + s)
        break
      }
      case "comment":
      case "score":
        if (textBox) (lines ?? [textOf(mark)]).forEach((line, i) => ctx.fillText(line, textBox.x1 + 4, textBox.y1 + 4 + step * (i + 0.5)))
        break
    }
    ctx.stroke()
  }
  ctx.restore()
}
