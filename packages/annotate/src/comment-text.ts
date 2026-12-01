/**
 * A comment as it is written on the page: plain text with maths in `$...$`,
 * typeset by MathJax (see math.ts). Laid out in lines that wrap between words
 * and formulas (never inside one); a line is as tall as its tallest formula.
 */
import { traceMath, typeset, type MathShape } from "./math"
import type { Ctx2D } from "./types"

export type Piece = { kind: "text"; text: string } | { kind: "math"; tex: string }

/** Formulas are drawn a little larger than their em, so TeX's small x-height matches the bold text beside it. */
const MATH_SCALE = 1.12
/** Text's own height above and below the baseline, as shares of the font size; with the gap, a plain line is 1.3 font sizes tall. */
const TEXT_ASCENT = 0.8
const TEXT_DESCENT = 0.3
const LINE_GAP = 0.2

/** Splits a comment at its `$` signs: text, maths, text, ... `\$` is a literal dollar. Throws on an unclosed `$`. */
export function splitMath(text: string): Piece[] {
  const pieces: Piece[] = []
  let buffer = ""
  let inMath = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === "\\" && text[i + 1] === "$") {
      buffer += inMath ? "\\$" : "$"
      i++
    } else if (c === "$") {
      if (buffer || inMath) pieces.push(inMath ? { kind: "math", tex: buffer } : { kind: "text", text: buffer })
      buffer = ""
      inMath = !inMath
    } else buffer += c
  }
  if (inMath) throw new Error("a $ is not closed")
  if (buffer) pieces.push({ kind: "text", text: buffer })
  return pieces
}

/** A LaTeX command typed outside the dollar signs, which would be written out as backslash code. */
const BARE_LATEX = /\\[a-zA-Z]+|[\^_]\{/u
/** Bangla inside maths has no glyph in MathJax's fonts. */
const BANGLA = /[ঀ-৿]/u

/** Why a comment cannot be written as it is: unclosed `$`, LaTeX outside `$...$`, Bangla inside, or TeX MathJax rejects. Empty when fine. */
/** A comment is a margin note, not a worked solution: at most this many lines of the solver's own, and this many formulas. */
export const MAX_COMMENT_LINES = 2
export const MAX_COMMENT_FORMULAS = 3

/**
 * Several comments on the same writing may have this many lines between them. Several missing points
 * at the end of one part each get their own one-line note, and 18% of live scripts were sent back for
 * three such notes when the limit was one comment's two lines. A solution split over comments is still
 * sent back: together they may have no more formulas than one comment.
 */
export const MAX_SAME_WRITING_LINES = 4

/** Why comments on the same writing are too long together (each must also be fine alone), or null. */
export function commentsTooLong(texts: string[]): string | null {
  if (texts.length === 1) return commentTooLong(texts[0]!)
  for (const text of texts) {
    const alone = commentTooLong(text)
    if (alone) return alone
  }
  const joined = texts.join("\n")
  const lines = joined.split("\n").filter((l) => l.trim()).length
  let formulas = 0
  try {
    formulas = splitMath(joined).filter((p) => p.kind === "math").length
  } catch {
    return null
  }
  if (lines <= MAX_SAME_WRITING_LINES && formulas <= MAX_COMMENT_FORMULAS) return null
  return `${lines} lines and ${formulas} formulas; comments on the same writing are at most ${MAX_SAME_WRITING_LINES} lines and ${MAX_COMMENT_FORMULAS} formulas together`
}

/** Why a comment is too long to be a margin note, or null. */
export function commentTooLong(text: string): string | null {
  const lines = text.split("\n").filter((l) => l.trim()).length
  let formulas = 0
  try {
    formulas = splitMath(text).filter((p) => p.kind === "math").length
  } catch {
    return null // commentProblems reports the unclosed $
  }
  if (lines <= MAX_COMMENT_LINES && formulas <= MAX_COMMENT_FORMULAS) return null
  return `${lines} lines and ${formulas} formulas; a comment is at most ${MAX_COMMENT_LINES} lines and ${MAX_COMMENT_FORMULAS} formulas`
}

export function commentProblems(text: string): string[] {
  let pieces: Piece[]
  try {
    pieces = splitMath(text)
  } catch (error) {
    return [(error as Error).message]
  }
  const problems: string[] = []
  for (const piece of pieces) {
    if (piece.kind === "text") {
      if (BARE_LATEX.test(piece.text)) problems.push(`LaTeX outside dollar signs in "${piece.text.trim()}"; put maths between $...$`)
      continue
    }
    if (!piece.tex.trim()) problems.push("an empty $$")
    else if (BANGLA.test(piece.tex)) problems.push(`Bangla inside $${piece.tex}$; keep words outside the dollar signs`)
    else {
      try {
        typeset(piece.tex)
      } catch (error) {
        problems.push(`$${piece.tex}$ does not typeset: ${(error as Error).message}`)
      }
    }
  }
  return problems
}

type Item = { kind: "text"; text: string; w: number; space: boolean } | { kind: "math"; tex: string; shape: MathShape; size: number; w: number; space: boolean } | { kind: "break" }

/** A word or formula in place. A formula's `size` is pixels per MathJax unit. */
export type LaidItem = ({ kind: "text"; text: string } | { kind: "math"; tex: string; shape: MathShape; size: number }) & { x: number; w: number }

export interface TextLine {
  items: LaidItem[]
  width: number
  /** Baseline, from the top of the layout. */
  baseline: number
  height: number
}

export interface TextLayout {
  lines: TextLine[]
  width: number
  height: number
  fontPx: number
}

/**
 * Lays `text` out in lines no wider than `max` pixels (a single word or
 * formula wider than that keeps its own line). The solver's own line breaks
 * stay. A formula wider than `fit` (the page) is shrunk to fit it. TeX that
 * does not typeset is written as it stands rather than failing the page; the
 * solver's tools never let such a comment through (`commentProblems`).
 * `ctx.font` must already be the font the text is drawn in.
 */
export function layoutText(ctx: Pick<Ctx2D, "measureText">, text: string, fontPx: number, max: number, fit = Infinity): TextLayout {
  const scale = (fontPx * MATH_SCALE) / 1000
  const items: Item[] = []
  // Whether the next item follows a space (or starts the comment).
  let space = false
  let pieces: Piece[]
  try {
    pieces = splitMath(text)
  } catch {
    pieces = [{ kind: "text", text }]
  }
  for (const piece of pieces) {
    if (piece.kind === "math") {
      let shape: MathShape | null = null
      try {
        shape = typeset(piece.tex)
      } catch {
        // Written as plain text below.
      }
      if (shape) {
        const shrink = Math.min(1, fit / Math.max(1e-6, shape.width * scale))
        items.push({ kind: "math", tex: piece.tex, shape, size: scale * shrink, w: shape.width * scale * shrink, space })
        space = false
        continue
      }
    }
    const plain = piece.kind === "math" ? `$${piece.tex}$` : piece.text
    for (const [i, paragraph] of plain.split("\n").entries()) {
      if (i > 0) {
        items.push({ kind: "break" })
        space = false
      }
      for (const match of paragraph.matchAll(/(\s*)(\S+)/g)) {
        items.push({ kind: "text", text: match[2]!, w: ctx.measureText(match[2]!).width, space: space || match[1]!.length > 0 })
        space = false
      }
      if (/\s$/.test(paragraph)) space = true
    }
  }
  const spaceW = ctx.measureText(" ").width
  const rows: Exclude<Item, { kind: "break" }>[][] = [[]]
  let width = 0
  for (const item of items) {
    const row = rows.at(-1)!
    if (item.kind === "break") {
      rows.push([])
      width = 0
      continue
    }
    const gap = row.length && item.space ? spaceW : 0
    if (row.length && width + gap + item.w > max && item.space) {
      rows.push([item])
      width = item.w
    } else {
      row.push(item)
      width += gap + item.w
    }
  }
  const lines: TextLine[] = []
  let top = 0
  for (const row of rows.filter((r) => r.length)) {
    let x = 0
    const laid: LaidItem[] = row.map((item, i) => {
      if (i > 0 && item.space) x += spaceW
      const at = x
      x += item.w
      return item.kind === "math" ? { kind: "math", tex: item.tex, shape: item.shape, size: item.size, x: at, w: item.w } : { kind: "text", text: item.text, x: at, w: item.w }
    })
    const ascent = Math.max(fontPx * TEXT_ASCENT, ...laid.map((l) => (l.kind === "math" ? l.shape.ascent * l.size : 0)))
    const descent = Math.max(fontPx * TEXT_DESCENT, ...laid.map((l) => (l.kind === "math" ? l.shape.descent * l.size : 0)))
    const height = Math.round(ascent + descent + fontPx * LINE_GAP)
    lines.push({ items: laid, width: Math.ceil(x), baseline: top + Math.round(fontPx * LINE_GAP * 0.5 + ascent), height })
    top += height
  }
  return { lines, width: Math.max(0, ...lines.map((l) => l.width)), height: top, fontPx }
}

/** The comment's lines as plain strings, maths in `$...$`, for messages and tests. */
export const plainLines = (layout: TextLayout) => layout.lines.map((l) => l.items.map((i) => (i.kind === "math" ? `$${i.tex}$` : i.text)).join(" "))

/**
 * Draws a layout with its top-left at (x, y) in the current fill colour and
 * font. `outline` (the paper's colour) rims every letter and formula first,
 * so the text stays readable where it crosses writing.
 */
export function drawText(ctx: Ctx2D, layout: TextLayout, x: number, y: number, outline?: string) {
  const ink = ctx.fillStyle
  ctx.save()
  ctx.textBaseline = "alphabetic"
  ctx.textAlign = "left"
  ctx.lineJoin = "round"
  for (const pass of outline ? (["outline", "ink"] as const) : (["ink"] as const)) {
    for (const line of layout.lines) {
      for (const item of line.items) {
        const left = x + item.x
        const base = y + line.baseline
        if (pass === "outline") {
          ctx.strokeStyle = outline
          ctx.lineWidth = Math.max(2, layout.fontPx * 0.22)
          if (item.kind === "text") ctx.strokeText(item.text, left, base)
          else {
            traceMath(ctx, item.shape, left, base, item.size)
            ctx.stroke()
          }
          continue
        }
        if (item.kind === "text") {
          ctx.fillText(item.text, left, base)
          continue
        }
        // TeX's glyphs are thin beside bold text: a fine stroke in the same red thickens them.
        traceMath(ctx, item.shape, left, base, item.size)
        ctx.fillStyle = ink
        ctx.fill()
        ctx.strokeStyle = ink
        ctx.lineWidth = Math.max(0.6, layout.fontPx * 0.045)
        ctx.stroke()
      }
    }
  }
  ctx.restore()
}
