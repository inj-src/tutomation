import type { Rect, Replies, Reply, Request } from "./messages"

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
 * Screenshots a region of the page in document pixels, including parts below
 * the fold, through the Chrome debugger (Chrome shows a "debugging" bar while
 * attached, for about a second).
 */
export async function captureRegion(tabId: number, rect: Rect): Promise<Uint8Array> {
  const target = { tabId }
  await browser.debugger.attach(target, "1.3")
  try {
    const { data } = (await browser.debugger.sendCommand(target, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height), scale: 1 },
    })) as { data: string }
    return Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  } finally {
    await browser.debugger.detach(target).catch(() => {})
  }
}

export async function download(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Could not download a script image (${response.status}).`)
  const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "image/jpeg"
  return { bytes: new Uint8Array(await response.arrayBuffer()), mimeType }
}
