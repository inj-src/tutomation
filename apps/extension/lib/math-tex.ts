/**
 * Runs in the page's main world (chrome.scripting, world MAIN): copies each
 * typeset formula's TeX from MathJax 3 to its container as `data-tex`, where the
 * content script can read it. Does nothing on a page without MathJax.
 */
export function tagMathTex() {
  const mathJax = (window as unknown as { MathJax?: { startup?: { document?: { math?: Iterable<{ math?: string; typesetRoot?: Element }> } } } }).MathJax
  let tagged = 0
  for (const item of mathJax?.startup?.document?.math ?? []) {
    if (item.typesetRoot && typeof item.math === "string") {
      item.typesetRoot.setAttribute("data-tex", item.math)
      tagged++
    }
  }
  return tagged
}
