import { describe, expect, it } from "vitest"

import { commentProblems, layoutText, plainLines, splitMath } from "./comment-text"
import { parseTransform, pathOps, typeset } from "./math"

const ctx = { measureText: (t: string) => ({ width: t.length * 10 }) }

/** Comments as the solver writes them in every subject: each must typeset cleanly. */
const GOOD = [
  "$\\theta_2 = 90^\\circ - \\theta_1$ থেকে $t_1 t_2 = \\frac{4v^2 \\sin\\theta_1 \\cos\\theta_1}{g^2}$",
  "$R = \\frac{1}{2} g t_1 t_2$",
  "$x = 0, \\frac{1}{2}$",
  "$\\sqrt{1 - x^2}$",
  "$\\int x\\,dx = \\frac{x^2}{2} + c$",
  "$\\vec{F} = m\\vec{a}$",
  "$v = 20\\ \\text{m/s}$",
  "$\\Delta H = -286\\ \\text{kJ mol}^{-1}$",
  "$\\ce{2H2 + O2 -> 2H2O}$",
  "$\\ce{ZnCl2}$",
  "$(2m - r)^2 + 2n^2 = 0$ অথবা $2m + r = 0$",
  "$\\therefore\\ x = \\pm 2$",
  "$\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$",
  "$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$",
  "পাতিত পানি কাই",
  "unit $\\text{m s}^{-2}$",
  "Costs \\$5",
]

describe("comments with maths", () => {
  it.each(GOOD)("typesets %s", (text) => {
    expect(commentProblems(text)).toEqual([])
    const layout = layoutText(ctx, text, 22, 400)
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThan(0)
  })

  it("sends back anything that would not draw cleanly", () => {
    expect(commentProblems("$x^2")[0]).toContain("not closed")
    expect(commentProblems("$\\frac{1$")[0]).toContain("does not typeset")
    expect(commentProblems("$\\notacommand{x}$")[0]).toContain("does not typeset")
    expect(commentProblems("$x$ and \\frac{1}{2}")[0]).toContain("outside dollar signs")
    expect(commentProblems("$x = শূন্য$")[0]).toContain("Bangla inside")
    expect(commentProblems("$$")).not.toEqual([])
  })

  it("splits text and maths at the dollar signs", () => {
    expect(splitMath("a $x$ b")).toEqual([
      { kind: "text", text: "a " },
      { kind: "math", tex: "x" },
      { kind: "text", text: " b" },
    ])
  })

  it("makes a line with a fraction taller than a plain line", () => {
    const plain = layoutText(ctx, "plain", 22, 400)
    const fraction = layoutText(ctx, "$\\frac{a}{b}$", 22, 400)
    expect(fraction.height).toBeGreaterThan(plain.height)
  })

  it("wraps between words and formulas, never inside a formula", () => {
    const layout = layoutText(ctx, "first $x^2 + y^2 = r^2$ then more words here", 22, 120)
    expect(layout.lines.length).toBeGreaterThan(1)
    expect(plainLines(layout).filter((l) => l.includes("$x^2 + y^2 = r^2$"))).toHaveLength(1)
  })

  it("shrinks a formula wider than the page to fit it", () => {
    const long = "$a + b + c + d + e + f + g + h + i + j + k + l + m + n + o + p + q + r + s + t$"
    expect(layoutText(ctx, long, 22, 300, 300).width).toBeLessThanOrEqual(300)
  })

  it("writes TeX that cannot be typeset as plain text instead of failing", () => {
    expect(plainLines(layoutText(ctx, "$\\frac{1$", 22, 400))).toEqual(["$\\frac{1$"])
  })
})

describe("MathJax outlines", () => {
  it("applies nested transforms", () => {
    const m = parseTransform("translate(10,5) scale(2)")
    expect(pathOps("M1 1L2 3Z", m)).toEqual([["M", 12, 7], ["L", 14, 11], ["Z"]])
  })

  it("reads smooth and relative curves", () => {
    const ops = pathOps("M0 0Q1 1 2 0T4 0l1 1", parseTransform(""))
    expect(ops).toEqual([["M", 0, 0], ["Q", 1, 1, 2, 0], ["Q", 3, -1, 4, 0], ["L", 5, 1]])
  })

  it("puts glyphs above the baseline, y down", () => {
    const x = typeset("x")
    const ys = x.ops.flatMap((op) => (op[0] === "M" || op[0] === "L" ? [op[2]] : []))
    expect(Math.min(...ys)).toBeLessThan(0)
    expect(x.ascent).toBeGreaterThan(0)
  })
})
