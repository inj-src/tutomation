/**
 * The portal's MathJax helper (/Scripts/mathjax-sutonnymj.js, read live 2026-12-04) empties each formula
 * typeset inside a hidden block, keeps its TeX in `data-sutonnymj-src`, and typesets it again the first
 * time the block is seen on screen, through an IntersectionObserver. A tab nobody sees never reports
 * that, so the sample answer of a hidden tab has blank gaps where its formulas go. `typesetUnseenMath`
 * does the helper's step itself: it puts each waiting formula's TeX back and has the page's MathJax
 * (the helper's wrapped `typesetPromise`, which also handles SutonnyMJ labels) typeset it. The TeX
 * stays in the attribute, so the helper's own later pass does the same again and changes nothing.
 */

/** Asks the extension to run `typesetUnseenMath` in the page's own world, where MathJax lives. Replies with how many formulas it typeset. */
export interface TypesetUnseenMathMessage {
  type: "typeset-unseen-math"
}

/** The attribute the helper keeps a waiting formula's TeX in. */
export const UNSEEN_MATH = "data-sutonnymj-src"

/** Whether `parts` hold formulas still waiting to be seen. */
export const hasUnseenMath = (parts: Element[]) => parts.some((part) => [...part.querySelectorAll(`[${UNSEEN_MATH}]`)].some((el) => !el.querySelector("mjx-container")))

/** Runs in the page (MAIN world): self-contained, since only its source is sent. */
export async function typesetUnseenMath(): Promise<number> {
  const mathJax = (window as unknown as { MathJax?: { typesetPromise?: (elements?: Element[]) => Promise<unknown> } }).MathJax
  const waiting = [...document.querySelectorAll("[data-sutonnymj-src]")].filter((el) => !el.querySelector("mjx-container"))
  if (!waiting.length || typeof mathJax?.typesetPromise !== "function") return 0
  for (const el of waiting) el.textContent = el.getAttribute("data-sutonnymj-src")
  // The helper finds the spans to mark for SutonnyMJ below the elements it is given, not on them: give their parents.
  const scopes = [...new Set(waiting.map((el) => el.parentElement ?? el))].filter((el, _i, all) => !all.some((other) => other !== el && other.contains(el)))
  // One timer, not a chain: this can run in a tab Chrome has hidden for hours.
  await Promise.race([mathJax.typesetPromise(scopes), new Promise((resolve) => setTimeout(resolve, 10_000))])
  return waiting.length
}
