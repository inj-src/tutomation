import { fetchDataUrl, type FetchDataUrlMessage } from "@/lib/data-url"
import { PORTAL } from "@/lib/portal"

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
})
