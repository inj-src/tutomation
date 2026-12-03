import { FLAGS } from "./rules"
import type { Mark } from "./types"

const kinds = { u: "underline", c: "circle", t: "tick", k: "correct", s: "strike", m: "comment", n: "comment" } as const

export const MIN_SUMMARY_CONFIDENCE = 0.6

export interface CompactGrade {
  m: number
  c: number
  a: unknown[]
  f?: string[]
  s?: string
}

export function compactGradeSchema(singlePage: boolean) {
  // The Responses function schema supports homogeneous `items`. Check positional types in decodeRows.
  const row = { type: "array", minItems: 5, maxItems: 6, items: { anyOf: [{ type: "number" }, { type: "string" }] } }
  const rows = { type: "array", items: row }
  return {
    type: "object",
    properties: {
      m: { type: "number", description: "Total marks" },
      c: { type: "number", description: "Confidence from 0 to 1" },
      a: singlePage ? rows : { type: "array", items: rows },
      f: { type: "array", items: { enum: [...FLAGS] }, description: "Omit when empty" },
      s: { type: "string", description: "Brief English summary when c < 0.6" },
    },
    required: ["m", "c", "a"],
    additionalProperties: false,
  }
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
