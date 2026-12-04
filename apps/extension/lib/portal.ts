import { dataUrlToBytes } from "./data-url"
import type { Evaluation, Rect, Replies, Reply, Request } from "./messages"

export const PORTAL = "https://teacher.udvash-unmesh.com"

/** The Udvash tab to drive: the active one if the teacher is on it, else the most recently used. */
export async function portalTab() {
  const tabs = await browser.tabs.query({ url: `${PORTAL}/*` })
  if (!tabs.length) throw new Error("No Udvash portal tab is open. Open teacher.udvash-unmesh.com and log in.")
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true, url: `${PORTAL}/*` })
  const tab = active ?? tabs.reduce((a, b) => ((b.lastAccessed ?? 0) > (a.lastAccessed ?? 0) ? b : a))
  return tab as typeof tab & { id: number }
}

/** `promise`, or an error saying `what` took longer than `ms`: for steps that can wait forever. */
export function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)}s.`)), ms)))
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** Asks the content script in `tabId` to do something; its errors become thrown errors. */
export async function ask<T extends Request["type"]>(tabId: number, request: Extract<Request, { type: T }>): Promise<Replies[T]> {
  let reply: Reply<T> | undefined
  try {
    reply = await browser.tabs.sendMessage(tabId, request)
  } catch {
    throw new Error("The Udvash tab is not ready (it may still be loading, or was open before the extension). Reload it and retry.")
  }
  if (!reply) throw new Error("The Udvash tab did not answer.")
  if (!reply.ok) throw new Error(reply.error)
  return reply.value
}

/** Loads `url` in the tab and waits until it has finished loading. */
export function goTo(tabId: number, url: string, timeoutMs = 30_000) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener)
      reject(new Error(`The page did not finish loading within ${timeoutMs / 1000}s.`))
    }, timeoutMs)
    const listener = (id: number, change: { status?: string }, tab: { url?: string }) => {
      if (id !== tabId || change.status !== "complete") return
      clearTimeout(timer)
      browser.tabs.onUpdated.removeListener(listener)
      resolve(tab.url ?? "")
    }
    browser.tabs.onUpdated.addListener(listener)
    void browser.tabs.update(tabId, { url })
  })
}

/**
 * Runs `start` (which makes the page navigate, e.g. a form submit) and waits
 * until the tab has started loading a new page and finished it.
 */
export function whileNavigating(tabId: number, start: () => Promise<unknown>, timeoutMs = 60_000) {
  return new Promise<string>((resolve, reject) => {
    let loading = false
    const done = (error?: Error, url = "") => {
      clearTimeout(timer)
      browser.tabs.onUpdated.removeListener(listener)
      if (error) reject(error)
      else resolve(url)
    }
    const timer = setTimeout(() => done(new Error(`The portal did not answer within ${timeoutMs / 1000}s.`)), timeoutMs)
    const listener = (id: number, change: { status?: string }, tab: { url?: string }) => {
      if (id !== tabId) return
      if (change.status === "loading") loading = true
      else if (change.status === "complete" && loading) done(undefined, tab.url ?? "")
    }
    browser.tabs.onUpdated.addListener(listener)
    start().catch((error: unknown) => done(error instanceof Error ? error : new Error(String(error))))
  })
}

/** How often `whileNavigatingEarly` asks the tab whether the next page answers yet. */
const EARLY_POLL_MS = 100

/**
 * `whileNavigating` for the early portal scrape: also ends as soon as the new page's content script
 * answers (about DOMContentLoaded; its images and styles may still be loading) with an evaluation of
 * the same question, with its student images, whose script is not `from.id`. The old page keeps answering with `from.id` until
 * the portal's answer replaces it, so an answer with another id comes from the new page. Anything else
 * (the same script again, another question, a login page) is not taken early: it waits for the full
 * load, as `whileNavigating` does. Gives the portal's `redirectMsg` (read from the same page as the
 * script, in one message) and the script, or null if it waited.
 */
export function whileNavigatingEarly(tabId: number, from: { id: string; key: string }, start: () => Promise<unknown>, timeoutMs = 60_000) {
  return new Promise<{ said: string; next: Evaluation | null }>((resolve, reject) => {
    let loading = false
    let finished = false
    const done = (error?: Error, said = "", next: Evaluation | null = null) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      browser.tabs.onUpdated.removeListener(listener)
      if (error) reject(error)
      else resolve({ said, next })
    }
    const timer = setTimeout(() => done(new Error(`The portal did not answer within ${timeoutMs / 1000}s.`)), timeoutMs)
    const listener = (id: number, change: { status?: string }, tab: { url?: string }) => {
      if (id !== tabId) return
      if (change.status === "loading") loading = true
      else if (change.status === "complete" && loading) done(undefined, portalSaid(tab.url))
    }
    const poll = async () => {
      while (!finished) {
        await new Promise((r) => setTimeout(r, EARLY_POLL_MS))
        if (finished) return
        // Not answering, or not an evaluation page, is expected while the next page loads.
        const shown = await ask(tabId, { type: "read-evaluation", includeReference: false }).catch(() => null)
        if (shown?.id && shown.id !== from.id && shown.key === from.key && shown.imageUrls.length) return done(undefined, shown.redirectMsg ?? "", shown)
      }
    }
    browser.tabs.onUpdated.addListener(listener)
    start().then(
      () => void poll(),
      (error: unknown) => done(error instanceof Error ? error : new Error(String(error))),
    )
  })
}

/**
 * What the portal said on the page it landed on: `redirectMsg` after a submit ("SuccessFully Update"), or `msg`
 * on the script list once a question is done (seen live 2026-12-04: "All Question evaluation completed for
 * Unique Set: 2, Unique Serial: 11", where the last script's submit lands).
 */
export function portalSaid(url: string | undefined) {
  if (!url) return ""
  const params = new URL(url).searchParams
  return params.get("redirectMsg") ?? params.get("msg") ?? ""
}

/** The portal saying the question has no script left: every one of it is graded. */
export const QUESTION_DONE = /evaluation completed/i

/** How long one screenshot may take. */
const CAPTURE_MS = 20_000

/** Chrome allows about two `captureVisibleTab` calls per second. */
const CAPTURE_GAP_MS = 600

/**
 * Screenshots a region of the page (document pixels), including parts below
 * the fold: scrolls it into view one screen at a time, takes ordinary
 * screenshots of the visible tab and stitches them. Uses no debugger, so
 * Chrome shows no "being debugged" bar; the page scrolls briefly instead.
 * The tab must be the visible tab of its window, so it is brought to front.
 */
export async function captureRegion(tabId: number, rect: Rect): Promise<Uint8Array> {
  const tab = await browser.tabs.update(tabId, { active: true })
  if (!tab?.windowId) throw new Error("Could not show the Udvash tab to photograph it.")
  const width = Math.ceil(rect.width)
  const height = Math.ceil(rect.height)
  const out = new OffscreenCanvas(width, height)
  const ctx = out.getContext("2d")!
  const start = await ask(tabId, { type: "viewport" })
  let lastShot = 0
  try {
    for (let y = rect.y; y < rect.y + height; ) {
      const view = await ask(tabId, { type: "scroll-to", y })
      const wait = CAPTURE_GAP_MS - (Date.now() - lastShot)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      // Chrome takes no screenshot of a window it is not drawing (minimised, covered, the screen off): it would wait.
      const shot = await createImageBitmap(
        await (await fetch(await within(CAPTURE_MS, "Photographing the question (is the browser window hidden or the screen off?)", browser.tabs.captureVisibleTab(tab.windowId, { format: "png" })))).blob(),
      )
      lastShot = Date.now()
      // Screenshots are in device pixels; the page speaks CSS pixels.
      const scale = shot.height / view.height
      // The part of the region this screen shows (the page may stop scrolling before `y`).
      const top = Math.max(y, view.scrollY)
      const bottom = Math.min(rect.y + height, view.scrollY + view.height)
      if (bottom <= top) break
      ctx.drawImage(shot, (rect.x - view.scrollX) * scale, (top - view.scrollY) * scale, width * scale, (bottom - top) * scale, 0, top - rect.y, width, bottom - top)
      shot.close()
      y = bottom
    }
  } finally {
    await ask(tabId, { type: "scroll-to", y: start.scrollY }).catch(() => {})
  }
  return new Uint8Array(await (await out.convertToBlob({ type: "image/png" })).arrayBuffer())
}

/** How long the page may take to draw the question itself, before the screenshot is tried instead. */
const DRAW_MS = 60_000

/** The page's own drawing of the region `read-evaluation` showed, as PNG bytes. */
async function drawInTab(tabId: number) {
  return dataUrlToBytes(await within(DRAW_MS, "Drawing the question", ask(tabId, { type: "draw-reference" })))
}

/**
 * Photographs the question and sample answer that `read-evaluation` (with the reference) just showed.
 * The page draws the region itself (see draw-reference.ts): it needs no screen, so the tab is neither
 * brought to front nor scrolled, and it works with the screen off, the window minimised or another
 * tab in front, where Chrome draws nothing a screenshot could copy. A drawing that fails or takes too
 * long falls back to screenshots of the tab, the way the photo was always taken. `drawn` says which.
 * `take` is for tests.
 */
export async function photographReference(
  tabId: number,
  shown: Evaluation,
  take: { draw: (tabId: number) => Promise<Uint8Array>; screenshot: (tabId: number, rect: Rect) => Promise<Uint8Array> } = { draw: drawInTab, screenshot: captureRegion },
): Promise<{ bytes: Uint8Array; drawn: boolean } | null> {
  if (!shown.referenceRect) return null
  try {
    return { bytes: await take.draw(tabId), drawn: true }
  } catch (error) {
    console.warn(`Drawing the question failed (${error instanceof Error ? error.message : error}); screenshotting it instead.`)
  }
  return { bytes: await take.screenshot(tabId, shown.referenceRect), drawn: false }
}

/** How long one script image may take to download. */
const DOWNLOAD_MS = 60_000

export async function download(url: string) {
  // A stalled download would hold the script open until the portal lets it go.
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) })
  if (!response.ok) throw new Error(`Could not download a script image (${response.status}).`)
  const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "image/jpeg"
  return { bytes: new Uint8Array(await response.arrayBuffer()), mimeType }
}
