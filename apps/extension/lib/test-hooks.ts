import { bytesToDataUrl } from "./data-url"
import { ask, captureRegion, photographReference, portalTab } from "./portal"

/**
 * For end-to-end checks from the side panel's console, before any sign-in: photographs the question
 * as `scrape` does (`screenshot`: by the screenshot path only), with how long it took. Reads the
 * open script's page only; it opens, submits and releases nothing.
 */
async function reference(screenshot = false) {
  const tab = await portalTab()
  const started = Date.now()
  const shown = await ask(tab.id, { type: "read-evaluation", includeReference: true })
  try {
    const rect = shown.referenceRect
    const photo = screenshot ? rect && { bytes: await captureRegion(tab.id, rect), drawn: false } : await photographReference(tab.id, shown)
    return photo && { drawn: photo.drawn, visibility: shown.visibility, rect, ms: Date.now() - started, png: bytesToDataUrl(photo.bytes, "image/png") }
  } finally {
    await ask(tab.id, { type: "hide-reference" })
  }
}

;(globalThis as { tutomationTest?: unknown }).tutomationTest = { reference }
