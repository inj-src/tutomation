import { afterEach, describe, expect, it, vi } from "vitest"

import { typesetUnseenMath } from "./unseen-math"

/** Just enough of an element for `typesetUnseenMath`. */
function span(tex: string, parent: object, typeset = false) {
  return {
    textContent: "",
    parentElement: parent,
    getAttribute: (name: string) => (name === "data-sutonnymj-src" ? tex : null),
    querySelector: (selector: string) => (selector === "mjx-container" && typeset ? {} : null),
  }
}
const scope = (name: string) => ({ name, contains: () => false })

afterEach(() => vi.unstubAllGlobals())

describe("typesetUnseenMath", () => {
  it("puts back each waiting formula's TeX and has MathJax typeset their parents", async () => {
    const answer = scope("answer")
    const header = scope("header")
    const spans = [span("\\(a^2\\)", answer), span("\\(b\\)", answer), span("\\(c\\)", header), span("\\(done\\)", header, true)]
    const typesetPromise = vi.fn(async () => {})
    vi.stubGlobal("document", { querySelectorAll: () => spans })
    vi.stubGlobal("window", { MathJax: { typesetPromise } })
    expect(await typesetUnseenMath()).toBe(3)
    expect(spans.map((s) => s.textContent)).toEqual(["\\(a^2\\)", "\\(b\\)", "\\(c\\)", ""])
    expect(typesetPromise).toHaveBeenCalledWith([answer, header])
  })

  it("does nothing when nothing waits or the page has no MathJax", async () => {
    vi.stubGlobal("document", { querySelectorAll: () => [span("\\(x\\)", scope("a"), true)] })
    vi.stubGlobal("window", { MathJax: { typesetPromise: vi.fn() } })
    expect(await typesetUnseenMath()).toBe(0)
    vi.stubGlobal("document", { querySelectorAll: () => [span("\\(x\\)", scope("a"))] })
    vi.stubGlobal("window", {})
    expect(await typesetUnseenMath()).toBe(0)
  })
})
