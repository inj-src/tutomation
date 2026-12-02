import { bijoyToUnicode } from "@kovapdf/bijoy-unicode"

/**
 * The question and sample answer as the portal shows them, kept for the
 * training dataset: the raw HTML (always), and Markdown made from it where it
 * converts cleanly. Runs in the content script, where each text run's real
 * font can be read.
 *
 * The portal's text is Word-exported HTML: Bangla in the SutonnyMJ font is
 * Bijoy ASCII, converted here to Unicode; SolaimanLipi text is already Unicode.
 * Answer maths carries its TeX in `data-sutonnymj-src`; question maths is typeset
 * by MathJax, whose TeX a main-world script copies to `data-tex` first (see
 * `tagMathTex`). Maths without TeX, and images, are marked so a reader knows.
 */
export interface QuestionText {
  questionHtml: string
  answerHtml: string | null
  /** The page's `<style>` blocks that give the Word classes their fonts. */
  styles: string
  markdown: string
  /** The fonts the text runs used, and how many runs could not be converted cleanly. */
  fonts: string[]
  untyped: number
  figures: number
}

const BLOCK = new Set(["P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "UL", "OL", "BLOCKQUOTE"])
const SKIP = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "BUTTON", "INPUT", "SELECT", "TEXTAREA"])

const firstFont = (el: Element) => (getComputedStyle(el).fontFamily.split(",")[0] ?? "").replace(/["']/g, "").trim()
const unwrapTex = (tex: string) => tex.replace(/ /g, " ").trim().replace(/^\\\(|\\\)$/g, "").replace(/^\\\[|\\\]$/g, "").trim()

/** One element's text as paragraphs of Markdown. */
function toMarkdown(root: Element, counts: { fonts: Set<string>; untyped: number; figures: number }) {
  const paragraphs: string[] = []
  let line = ""
  // Text runs of one font are joined before converting: a prebase vowel sign can sit in its own span.
  let run = { font: "", text: "" }
  const flushRun = () => {
    if (!run.text) return
    counts.fonts.add(run.font)
    line += /sutonny/i.test(run.font) ? bijoyToUnicode(run.text, { keepEnglish: false }) : run.text
    run = { font: "", text: "" }
  }
  const put = (text: string) => {
    flushRun()
    line += text
  }
  const breakLine = () => {
    flushRun()
    const text = line.replace(/[ \t ]+/g, " ").trim()
    if (text) paragraphs.push(text)
    line = ""
  }
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ""
      if (!text) return
      const font = node.parentElement ? firstFont(node.parentElement) : ""
      if (run.text && run.font !== font) flushRun()
      run.font = font
      run.text += text
      return
    }
    if (!(node instanceof Element) || SKIP.has(node.tagName)) return
    if (node instanceof HTMLElement && getComputedStyle(node).display === "none") return
    const tag = node.tagName
    if (tag === "MJX-CONTAINER") {
      const tex = node.getAttribute("data-tex")
      if (!tex) counts.untyped++
      put(tex ? ` $${unwrapTex(tex)}$ ` : " $(maths)$ ")
      return
    }
    if (node.classList.contains("math-tex") && node.hasAttribute("data-sutonnymj-src")) {
      put(` $${unwrapTex(node.getAttribute("data-sutonnymj-src")!)}$ `)
      return
    }
    if (tag === "IMG" || tag === "SVG" || tag === "CANVAS") {
      counts.figures++
      put(` [Figure ${counts.figures}] `)
      return
    }
    if (tag === "BR") return breakLine()
    if (tag === "SUB" || tag === "SUP") {
      put(`<${tag.toLowerCase()}>`)
      node.childNodes.forEach(walk)
      put(`</${tag.toLowerCase()}>`)
      return
    }
    if (tag === "TD" || tag === "TH") {
      node.childNodes.forEach(walk)
      put(" | ")
      return
    }
    const block = BLOCK.has(tag)
    if (block) breakLine()
    node.childNodes.forEach(walk)
    if (block) breakLine()
  }
  walk(root)
  breakLine()
  return paragraphs.join("\n\n")
}

/** Reads the question (and the sample answer, when shown) from the open evaluation page. */
export function readQuestionText(question: Element, answer: Element | null): QuestionText {
  const counts = { fonts: new Set<string>(), untyped: 0, figures: 0 }
  const parts = [`## Question\n\n${toMarkdown(question, counts)}`]
  if (answer) parts.push(`## Sample answer and mark distribution\n\n${toMarkdown(answer, counts)}`)
  const styles = [...document.querySelectorAll("style")]
    .map((s) => s.textContent ?? "")
    .filter((css) => /font-family/i.test(css) && !/tutomation/i.test(css))
    .join("\n")
    .slice(0, 200_000)
  return {
    questionHtml: question.outerHTML,
    answerHtml: answer?.outerHTML ?? null,
    styles,
    markdown: `${parts.join("\n\n")}\n`,
    fonts: [...counts.fonts].filter(Boolean),
    untyped: counts.untyped,
    figures: counts.figures,
  }
}
