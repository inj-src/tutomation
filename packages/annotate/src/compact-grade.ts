import { FLAGS } from "./rules"
import type { Mark } from "./types"

const kinds = { u: "underline", c: "circle", t: "tick", k: "correct", s: "strike", m: "comment", n: "comment" } as const

export const MIN_SUMMARY_CONFIDENCE = 0.6

export interface CompactGrade {
  p?: unknown[]
  m: number
  c: number
  a: unknown[]
  f?: string[]
  s?: string
}

/** With \`steps\`, the total is preceded by one credit row per point of the mark distribution and must be their sum. */
export function compactGradeSchema(singlePage: boolean, steps = false) {
  // The Responses function schema supports homogeneous `items`. Check positional types in decodeRows.
  const row = { type: "array", minItems: 5, maxItems: 6, items: { anyOf: [{ type: "number" }, { type: "string" }] } }
  const rows = { type: "array", items: row }
  const a = singlePage ? rows : { type: "array", items: rows }
  const rest = {
    c: { type: "number", description: "Confidence from 0 to 1" },
    f: { type: "array", items: { enum: [...FLAGS] }, description: "Omit when empty" },
    s: { type: "string", description: "Brief English summary when c < 0.6" },
  }
  if (steps) {
    const step = { type: "array", minItems: 3, maxItems: 3, items: { anyOf: [{ type: "number" }, { type: "string" }] } }
    return {
      type: "object",
      properties: {
        p: { type: "array", items: step, description: "One row per point of the mark distribution: [credit given, credit available, reason in under 15 words]" },
        m: { type: "number", description: "Total marks: the sum of the credit given in p" },
        c: rest.c, a, f: rest.f, s: rest.s,
      },
      required: ["p", "m", "c", "a"],
      additionalProperties: false,
    }
  }
  return {
    type: "object",
    properties: { m: { type: "number", description: "Total marks" }, c: rest.c, a, f: rest.f, s: rest.s },
    required: ["m", "c", "a"],
    additionalProperties: false,
  }
}

/** The credit rows' total, or why they are malformed. */
export function stepCredit(steps: unknown): number | string {
  if (!Array.isArray(steps) || !steps.length) return "p needs one row per point of the mark distribution."
  let total = 0
  for (const [i, row] of steps.entries()) {
    const [given, available, reason] = Array.isArray(row) ? row as unknown[] : []
    if (typeof given !== "number" || typeof available !== "number" || typeof reason !== "string") return `p row ${i + 1} must be [credit given, credit available, reason].`
    if (given < 0 || given > available) return `p row ${i + 1} gives ${given} of ${available}; credit given must be from 0 to the credit available.`
    total += given
  }
  return +total.toFixed(2)
}

export function decodeRows(rows: unknown): Mark[] | string {
  if (!Array.isArray(rows)) return "Expected an array of annotation rows."
  const marks: Mark[] = []
  for (const [i, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length < 5 || row.length > 6) return `Annotation row ${i + 1} needs a kind, four coordinates and optional comment.`
    const [code, x1, y1, x2, y2, text] = row as unknown[]
    if (typeof code !== "string" || !Object.hasOwn(kinds, code)) return `Unknown annotation kind in row ${i + 1}.`
    if (typeof x1 !== "number" || typeof y1 !== "number" || typeof x2 !== "number" || typeof y2 !== "number") return `Coordinates in row ${i + 1} must be numbers.`
    const kind = kinds[code as keyof typeof kinds]
    const box = { x1, y1, x2, y2 }
    const hasText = typeof text === "string" && text.trim() !== ""
    if ((kind === "comment" && !hasText) || (row.length === 6 && (!hasText || !["u", "c", "m", "n"].includes(code)))) {
      return `Row ${i + 1} needs a nonempty comment for m or n, optionally for u or c, and no text for other kinds.`
    }
    if (kind !== "comment") marks.push({ kind, box })
    if (hasText) marks.push({ kind: "comment", box, text, ...(code === "n" ? { next: true } : {}) })
  }
  return marks
}
