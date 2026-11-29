/**
 * LaTeX in comments, typeset by MathJax and drawn as pen-red outlines.
 *
 * MathJax turns TeX into SVG whose glyphs are inline paths (fontCache "none").
 * The SVG is never decoded as an image: its tree is walked once into a flat list
 * of path commands, with every transform applied, in MathJax units (1000 = 1em,
 * y down, baseline at 0). Drawing is then plain moveTo/lineTo/curve calls, so it
 * works the same on the extension's OffscreenCanvas and on Node's canvas, needs
 * no fonts, and stays synchronous.
 */
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js"
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js"
import "mathjax-full/js/input/tex/ams/AmsConfiguration.js"
import "mathjax-full/js/input/tex/mhchem/MhchemConfiguration.js"
import { TeX } from "mathjax-full/js/input/tex.js"
import { mathjax } from "mathjax-full/js/mathjax.js"
import { SVG } from "mathjax-full/js/output/svg.js"

import type { Ctx2D } from "./types"

/** One drawing command in MathJax units, already transformed: M/L take x,y; Q x1,y1,x,y; C x1,y1,x2,y2,x,y. */
export type MathOp = ["M" | "L", number, number] | ["Q", number, number, number, number] | ["C", number, number, number, number, number, number] | ["Z"]

/** A typeset formula. Sizes are in MathJax units: 1000 is the font size. */
export interface MathShape {
  width: number
  /** Height above the baseline. */
  ascent: number
  /** Depth below the baseline. */
  descent: number
  ops: MathOp[]
}

type Node = unknown
const adaptor = liteAdaptor()
RegisterHTMLHandler(adaptor)
const document = mathjax.document("", {
  InputJax: new TeX({
    packages: ["base", "ams", "mhchem"],
    // A mistake in the TeX is the solver's to fix: throw instead of drawing MathJax's red error box.
    formatError: (_jax: unknown, error: Error) => {
      throw error
    },
  }),
  OutputJax: new SVG({ fontCache: "none" }),
})

type Matrix = [number, number, number, number, number, number]
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
]

/** An SVG `transform` attribute as one matrix: translate, scale and matrix, which are all MathJax writes. */
export function parseTransform(value: string | null | undefined): Matrix {
  let m = IDENTITY
  for (const [, name, args] of (value ?? "").matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const n = args!.split(/[\s,]+/).filter(Boolean).map(Number)
    if (name === "translate") m = multiply(m, [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0])
    else if (name === "scale") m = multiply(m, [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0])
    else if (name === "matrix" && n.length === 6) m = multiply(m, n as Matrix)
  }
  return m
}

/** An SVG path's `d`, in absolute or relative commands, as transformed ops. */
export function pathOps(d: string, m: Matrix): MathOp[] {
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
  const ops: MathOp[] = []
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g) ?? []
  let i = 0
  let command = ""
  let x = 0
  let y = 0
  let startX = 0
  let startY = 0
  // The last control point, for the smooth curves T and S.
  let control: [number, number] | null = null
  const num = () => Number(tokens[i++])
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i]!)) command = tokens[i++]!
    const rel = command === command.toLowerCase()
    const dx = rel ? x : 0
    const dy = rel ? y : 0
    switch (command.toUpperCase()) {
      case "M": {
        x = num() + dx
        y = num() + dy
        startX = x
        startY = y
        ops.push(["M", ...at(x, y)])
        // Further pairs after a move are lines.
        command = rel ? "l" : "L"
        control = null
        break
      }
      case "L":
        x = num() + dx
        y = num() + dy
        ops.push(["L", ...at(x, y)])
        control = null
        break
      case "H":
        x = num() + dx
        ops.push(["L", ...at(x, y)])
        control = null
        break
      case "V":
        y = num() + (rel ? y : 0)
        ops.push(["L", ...at(x, y)])
        control = null
        break
      case "Q": {
        const cx = num() + dx
        const cy = num() + dy
        x = num() + dx
        y = num() + dy
        ops.push(["Q", ...at(cx, cy), ...at(x, y)])
        control = [cx, cy]
        break
      }
      case "T": {
        const prev: [number, number] | null = control
        const cx: number = prev ? 2 * x - prev[0] : x
        const cy: number = prev ? 2 * y - prev[1] : y
        x = num() + dx
        y = num() + dy
        ops.push(["Q", ...at(cx, cy), ...at(x, y)])
        control = [cx, cy]
        break
      }
      case "C": {
        const c1 = [num() + dx, num() + dy] as const
        const c2x = num() + dx
        const c2y = num() + dy
        x = num() + dx
        y = num() + dy
        ops.push(["C", ...at(c1[0], c1[1]), ...at(c2x, c2y), ...at(x, y)])
        control = [c2x, c2y]
        break
      }
      case "S": {
        const prev: [number, number] | null = control
        const c1x: number = prev ? 2 * x - prev[0] : x
        const c1y: number = prev ? 2 * y - prev[1] : y
        const c2x = num() + dx
        const c2y = num() + dy
        x = num() + dx
        y = num() + dy
        ops.push(["C", ...at(c1x, c1y), ...at(c2x, c2y), ...at(x, y)])
        control = [c2x, c2y]
        break
      }
      case "Z":
        ops.push(["Z"])
        x = startX
        y = startY
        control = null
        break
      default:
        // Arcs (A) never appear in MathJax's glyphs; skip their numbers rather than misread them.
        i++
    }
  }
  return ops
}

/** Walks MathJax's SVG into ops. Text nodes mean a character MathJax has no glyph for (Bangla, say). */
function walk(node: Node, m: Matrix, ops: MathOp[], unknown: string[]) {
  const kind = adaptor.kind(node as never)
  if (kind === "#text" || kind === "#comment") return
  const matrix = multiply(m, parseTransform(adaptor.getAttribute(node as never, "transform") as string))
  if (kind === "path") {
    ops.push(...pathOps(String(adaptor.getAttribute(node as never, "d") ?? ""), matrix))
    return
  }
  if (kind === "rect") {
    const [x, y, w, h] = ["x", "y", "width", "height"].map((a) => Number(adaptor.getAttribute(node as never, a) ?? 0)) as [number, number, number, number]
    const at = (px: number, py: number): [number, number] => [matrix[0] * px + matrix[2] * py + matrix[4], matrix[1] * px + matrix[3] * py + matrix[5]]
    ops.push(["M", ...at(x, y)], ["L", ...at(x + w, y)], ["L", ...at(x + w, y + h)], ["L", ...at(x, y + h)], ["Z"])
    return
  }
  if (kind === "text") {
    unknown.push(adaptor.textContent(node as never))
    return
  }
  for (const child of adaptor.childNodes(node as never)) walk(child, matrix, ops, unknown)
}

const cache = new Map<string, MathShape>()

/** Typesets inline TeX (what sits between `$...$`). Throws with MathJax's message when the TeX is wrong. */
export function typeset(tex: string): MathShape {
  const hit = cache.get(tex)
  if (hit) return hit
  const container = document.convert(tex, { display: false })
  const svg = adaptor.firstChild(container as never)
  const [, minY, width, height] = String(adaptor.getAttribute(svg as never, "viewBox") ?? "0 0 0 0").split(/\s+/).map(Number) as [number, number, number, number]
  const ops: MathOp[] = []
  const unknown: string[] = []
  for (const child of adaptor.childNodes(svg as never)) walk(child, IDENTITY, ops, unknown)
  if (unknown.length) throw new Error(`no maths glyph for "${unknown.join("")}"; write words outside the dollar signs`)
  const shape = { width, ascent: -minY, descent: height + minY, ops }
  if (cache.size > 500) cache.clear()
  cache.set(tex, shape)
  return shape
}

/** Traces a formula's outline at (x, baseline) with `scale` pixels per MathJax unit; the caller fills or strokes it. */
export function traceMath(ctx: Ctx2D, shape: MathShape, x: number, baseline: number, scale: number) {
  const X = (v: number) => x + v * scale
  const Y = (v: number) => baseline + v * scale
  ctx.beginPath()
  for (const op of shape.ops) {
    if (op[0] === "M") ctx.moveTo(X(op[1]), Y(op[2]))
    else if (op[0] === "L") ctx.lineTo(X(op[1]), Y(op[2]))
    else if (op[0] === "Q") ctx.quadraticCurveTo(X(op[1]), Y(op[2]), X(op[3]), Y(op[4]))
    else if (op[0] === "C") ctx.bezierCurveTo(X(op[1]), Y(op[2]), X(op[3]), Y(op[4]), X(op[5]), Y(op[6]))
    else ctx.closePath()
  }
}
