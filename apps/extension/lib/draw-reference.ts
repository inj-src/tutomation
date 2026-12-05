import { domToCanvas } from "modern-screenshot"

import { dataUrlToBytes } from "./data-url"
import type { Rect } from "./messages"

/**
 * Draws the question and sample answer without the screen: for a tab Chrome is not drawing (the
 * screen off, the window minimised or covered, another tab in front), where a screenshot has
 * nothing to copy. Each part is copied into an SVG with its computed styles, the page's web fonts
 * (MathJax's among them) and its images inlined, and drawn onto a canvas the size of `rect`, at
 * the scale of the screenshots (one pixel per CSS pixel). Runs in the content script.
 */

/** Gives a file as a data URL. */
export type FetchDataUrl = (url: string) => Promise<string>

/** The family names in a `font-family` value, lower case and unquoted. */
export function splitFamilies(value: string) {
  return value
    .split(",")
    .map((name) => name.trim().replace(/^["']|["']$/g, "").toLowerCase())
    .filter(Boolean)
}

/** `url(...)` references in CSS text, as written (quotes taken off), skipping data URLs. */
export function cssUrls(cssText: string) {
  return [...cssText.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)].map((m) => m[2]!.trim()).filter((url) => !url.startsWith("data:"))
}

/** `cssText` with each `url(...)` (resolved against `base`) replaced by the file as a data URL. A file that fails becomes an empty one, which the browser passes over for the next `src`. */
export async function inlineCssUrls(cssText: string, base: string, fetchDataUrl: FetchDataUrl) {
  let out = cssText
  for (const url of new Set(cssUrls(cssText))) {
    const data = await fetchDataUrl(new URL(url, base).href).catch(() => "data:,")
    const written = new RegExp(`url\\(\\s*(["']?)${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1\\s*\\)`, "g")
    out = out.replace(written, () => `url("${data}")`)
  }
  return out
}

/** The font families the drawn elements (and their `::before`/`::after`, where MathJax puts its characters) use. */
function usedFamilies(parts: Element[]) {
  const families = new Set<string>()
  const add = (style: CSSStyleDeclaration) => splitFamilies(style.fontFamily).forEach((name) => families.add(name))
  for (const part of parts) {
    for (const el of [part, ...part.querySelectorAll("*")]) {
      add(getComputedStyle(el))
      for (const pseudo of ["::before", "::after"]) {
        const style = getComputedStyle(el, pseudo)
        if (style.content && style.content !== "none" && style.content !== "normal") add(style)
      }
    }
  }
  return families
}

/** The page's `@font-face` rules, each with the address its URLs are relative to. Style sheets the page cannot read (other sites') are fetched. */
async function fontFaces(fetchDataUrl: FetchDataUrl) {
  const faces: { rule: CSSFontFaceRule; base: string }[] = []
  const walk = async (rules: CSSRuleList, base: string) => {
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) faces.push({ rule, base })
      else if (rule instanceof CSSImportRule) await sheet(rule.styleSheet, rule.href ? new URL(rule.href, base).href : null)
      else if ("cssRules" in rule) await walk((rule as CSSGroupingRule).cssRules, base)
    }
  }
  const sheet = async (styleSheet: CSSStyleSheet | null, href: string | null) => {
    let rules: CSSRuleList | null = null
    try {
      rules = styleSheet?.cssRules ?? null
    } catch {
      // Another site's style sheet: its rules are not readable here.
    }
    const base = href ?? document.baseURI
    if (rules) return walk(rules, base)
    if (!href) return
    try {
      const parsed = new CSSStyleSheet({ baseURL: href })
      parsed.replaceSync(new TextDecoder().decode(dataUrlToBytes(await fetchDataUrl(href))))
      await walk(parsed.cssRules, href)
    } catch {
      // Without it the text falls back to another font; the drawing still goes on.
    }
  }
  for (const styleSheet of document.styleSheets) await sheet(styleSheet, styleSheet.href)
  return faces
}

/** The `@font-face` rules for `families`, their font files inlined. */
async function fontCss(families: Set<string>, fetchDataUrl: FetchDataUrl) {
  const wanted = (await fontFaces(fetchDataUrl)).filter(({ rule }) => splitFamilies(rule.style.getPropertyValue("font-family")).some((name) => families.has(name)))
  const inlined = await Promise.all(wanted.map(({ rule, base }) => inlineCssUrls(rule.cssText, base, fetchDataUrl)))
  return inlined.join("\n")
}

/**
 * Whether `node` is drawn. MathJax puts a copy of each formula as MathML (`mjx-assistive-mml`) next to
 * what it shows, for screen readers, hidden on the page by a clip. The drawing does not keep that clip,
 * so the copy showed: every symbol twice ("RR", "mWmW"), and blue "◂…▸" arrows where Chrome draws the
 * copy's collapsible parts (MathML `maction`) by their first child, MathJax's collapsed marker.
 */
export const isDrawn = (node: Pick<Node, "nodeName">) => node.nodeName.toUpperCase() !== "MJX-ASSISTIVE-MML"

/** The colour behind `el`: the first ancestor's background that is not see-through, else white. */
function backgroundBehind(el: Element) {
  for (let node: Element | null = el; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor
    if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color
  }
  return "#ffffff"
}

/** Draws `parts` (document pixels `rect` around them) into a PNG, as a data URL. */
export async function drawReference(parts: Element[], rect: Rect, fetchDataUrl: FetchDataUrl) {
  // A part inside another is drawn with it.
  const tops = parts.filter((part) => !parts.some((other) => other !== part && other.contains(part)))
  const css = await fontCss(usedFamilies(tops), fetchDataUrl)
  const width = Math.ceil(rect.width)
  const height = Math.ceil(rect.height)
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")!
  ctx.fillStyle = backgroundBehind(tops[0]!)
  ctx.fillRect(0, 0, width, height)
  for (const part of tops) {
    const box = part.getBoundingClientRect()
    const drawn = await domToCanvas(part, {
      scale: 1,
      // The fonts were gathered above, including other sites' style sheets the library cannot read.
      font: css ? { cssText: css } : false,
      // Images on other sites would need CORS from the page: they come through the extension instead.
      fetchFn: (url) => fetchDataUrl(url).catch(() => false as const),
      timeout: 20_000,
      filter: isDrawn,
    })
    ctx.drawImage(drawn, box.left + scrollX - rect.x, box.top + scrollY - rect.y)
  }
  return canvas.toDataURL("image/png")
}
