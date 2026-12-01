import type { Rect, ReferenceImage, Replies, Reply, Request } from "./messages"

export const PORTAL = "https://teacher.udvash-unmesh.com"

/** The Udvash tab to drive: the active one if the teacher is on it, else the most recently used. */
export async function portalTab() {
  const tabs = await browser.tabs.query({ url: `${PORTAL}/*` })
  if (!tabs.length) throw new Error("No Udvash portal tab is open. Open teacher.udvash-unmesh.com and log in.")
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true, url: `${PORTAL}/*` })
  const tab = active ?? tabs.reduce((a, b) => ((b.lastAccessed ?? 0) > (a.lastAccessed ?? 0) ? b : a))
  return tab as typeof tab & { id: number }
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
      const shot = await createImageBitmap(await (await fetch(await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" }))).blob())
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

export async function download(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Could not download a script image (${response.status}).`)
  const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "image/jpeg"
  return { bytes: new Uint8Array(await response.arrayBuffer()), mimeType }
}

/** An image of the question and sample answer, ready for the solver to copy onto a script. */
export interface ReferenceFigureFile {
  bytes: Uint8Array
  mimeType: string
  /** Where it sits on the reference photo, in the photo's pixels (the page's CSS pixels). */
  rect: Rect
  /** Its address, shortened (a data URL can be megabytes). */
  src: string
  /** "download": the original file. "screenshot": cut from the reference photo, because the download failed (`error`). */
  source: "download" | "screenshot"
  error?: string
}

/**
 * Fetches each image of the question and sample answer at its own resolution. One that cannot be
 * fetched or decoded (another site that refuses the extension, an SVG) is cut from the reference photo
 * at exactly its place on the page instead: softer, but still that image and nothing around it.
 */
export async function referenceFigures(images: ReferenceImage[], reference: Uint8Array): Promise<ReferenceFigureFile[]> {
  let photo: Promise<ImageBitmap> | undefined
  return Promise.all(
    images.map(async ({ src, rect }) => {
      const short = src.length > 160 ? `${src.slice(0, 160)}…` : src
      try {
        const response = await fetch(src, { signal: AbortSignal.timeout(10_000) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const blob = await response.blob()
        if (!blob.type.startsWith("image/") || blob.type === "image/svg+xml") throw new Error(`not a bitmap image (${blob.type || "no type"})`)
        // It has to decode here too, or the solver could not draw it.
        ;(await createImageBitmap(blob)).close()
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type, rect, src: short, source: "download" as const }
      } catch (error) {
        photo ??= createImageBitmap(new Blob([reference as BlobPart], { type: "image/png" }))
        const shot = await photo
        const x = Math.max(0, Math.floor(rect.x))
        const y = Math.max(0, Math.floor(rect.y))
        const width = Math.max(1, Math.min(shot.width - x, Math.ceil(rect.width)))
        const height = Math.max(1, Math.min(shot.height - y, Math.ceil(rect.height)))
        const canvas = new OffscreenCanvas(width, height)
        canvas.getContext("2d")!.drawImage(shot, x, y, width, height, 0, 0, width, height)
        const blob = await canvas.convertToBlob({ type: "image/png" })
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: "image/png", rect, src: short, source: "screenshot" as const, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
}
