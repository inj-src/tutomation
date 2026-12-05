import { describe, expect, it } from "vitest"

import { bytesToDataUrl, dataUrlToBytes } from "./data-url"
import { cssUrls, inlineCssUrls, isDrawn, splitFamilies } from "./draw-reference"

describe("isDrawn", () => {
  it("leaves out MathJax's copy of a formula for screen readers, and nothing else", () => {
    expect(isDrawn({ nodeName: "MJX-ASSISTIVE-MML" })).toBe(false)
    expect(["MJX-CONTAINER", "MJX-MATH", "math", "SPAN", "#text"].map((nodeName) => isDrawn({ nodeName }))).toEqual([true, true, true, true, true])
  })
})

describe("splitFamilies", () => {
  it("lower-cases and unquotes each family", () => {
    expect(splitFamilies(`"SutonnyMJ", MJXZERO, 'MJXTEX-I', serif`)).toEqual(["sutonnymj", "mjxzero", "mjxtex-i", "serif"])
  })
})

describe("cssUrls", () => {
  it("finds quoted and bare URLs and skips data URLs", () => {
    const css = `src: url("a/b.woff") format("woff"), url(c.ttf), url('data:font/woff;base64,AAA'), local(X)`
    expect(cssUrls(css)).toEqual(["a/b.woff", "c.ttf"])
  })
})

describe("inlineCssUrls", () => {
  const rule = `@font-face { font-family: MJXTEX; src: url("fonts/MathJax_Main.woff") format("woff"), url("fonts/MathJax_Main.otf") format("opentype"); }`

  it("fetches each file against the sheet's address and puts it in as a data URL", async () => {
    const asked: string[] = []
    const out = await inlineCssUrls(rule, "https://cdn.example/mathjax/chtml.css", async (url) => {
      asked.push(url)
      return `data:font/x;base64,${asked.length}`
    })
    expect(asked).toEqual(["https://cdn.example/mathjax/fonts/MathJax_Main.woff", "https://cdn.example/mathjax/fonts/MathJax_Main.otf"])
    expect(out).toContain(`url("data:font/x;base64,1") format("woff")`)
    expect(out).toContain(`url("data:font/x;base64,2") format("opentype")`)
    expect(out).not.toContain("fonts/MathJax_Main")
  })

  it("puts an empty file in for one that fails, so the next source is tried", async () => {
    const out = await inlineCssUrls(rule, "https://cdn.example/", async (url) => {
      if (url.endsWith(".woff")) throw new Error("404")
      return "data:font/otf;base64,BBB"
    })
    expect(out).toContain(`url("data:,") format("woff"), url("data:font/otf;base64,BBB") format("opentype")`)
  })

  it("replaces every use of the same file", async () => {
    const css = `a { background: url(x.png) } b { background: url("x.png") }`
    expect(await inlineCssUrls(css, "https://p.example/", async () => "data:image/png;base64,Q")).toBe(`a { background: url("data:image/png;base64,Q") } b { background: url("data:image/png;base64,Q") }`)
  })
})

describe("data URLs", () => {
  it("round-trips bytes", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 137, 80, 78, 71])
    const url = bytesToDataUrl(bytes, "image/png")
    expect(url.startsWith("data:image/png;base64,")).toBe(true)
    expect([...dataUrlToBytes(url)]).toEqual([...bytes])
  })

  it("reads a plain one", () => {
    expect(new TextDecoder().decode(dataUrlToBytes("data:text/css,a%20%7B%7D"))).toBe("a {}")
  })
})
