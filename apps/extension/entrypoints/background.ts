import { fetchDataUrl, type FetchDataUrlMessage } from "@/lib/data-url"
import { PORTAL } from "@/lib/portal"
import { typesetUnseenMath, type TypesetUnseenMathMessage } from "@/lib/unseen-math"

export default defineBackground(() => {
  // Clicking the toolbar icon opens the side panel.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })

  // The portal tab draws the question itself when Chrome is not drawing the tab (see draw-reference.ts). Its
  // images and fonts can be on other sites that send no CORS headers; the extension may fetch them, so it does.
  browser.runtime.onMessage.addListener((message: FetchDataUrlMessage, sender, respond) => {
    if (message?.type !== "fetch-data-url") return
    // Only the content script in a portal tab asks.
    if (sender.id !== browser.runtime.id || !sender.tab?.url?.startsWith(`${PORTAL}/`)) return
    fetchDataUrl(message.url).then(
      (value) => respond({ ok: true, value }),
      (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    )
    return true
  })

  // The same tab's formulas that wait to be seen before they are typeset (see unseen-math.ts): MathJax lives
  // in the page's own world, which only the extension can reach.
  browser.runtime.onMessage.addListener((message: TypesetUnseenMathMessage, sender, respond) => {
    if (message?.type !== "typeset-unseen-math") return
    const tabId = sender.tab?.id
    if (sender.id !== browser.runtime.id || tabId === undefined || !sender.tab?.url?.startsWith(`${PORTAL}/`)) return
    browser.scripting.executeScript({ target: { tabId, frameIds: [sender.frameId ?? 0] }, world: "MAIN", func: typesetUnseenMath }).then(
      ([result]) => respond({ ok: true, value: (result?.result as number | undefined) ?? 0 }),
      (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    )
    return true
  })
})
