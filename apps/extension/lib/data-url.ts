/** Files as data URLs, for drawing the question in the page (see draw-reference.ts). */

/** The largest file the page may have fetched for it: a question's images and fonts are far smaller. */
const MAX_BYTES = 20_000_000

/** How long one file may take. */
const FETCH_MS = 30_000

export function bytesToDataUrl(bytes: Uint8Array, mimeType: string) {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768))
  return `data:${mimeType};base64,${btoa(binary)}`
}

export function dataUrlToBytes(dataUrl: string) {
  const [head = "", body = ""] = dataUrl.split(/,(.*)/s)
  if (!head.endsWith(";base64")) return new TextEncoder().encode(decodeURIComponent(body))
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
}

/** Fetches `url` and gives it as a data URL. */
export async function fetchDataUrl(url: string, init: RequestInit = {}) {
  if (!/^https?:/.test(url)) throw new Error(`Not a web address: ${url.slice(0, 80)}`)
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_MS) })
  if (!response.ok) throw new Error(`${response.status} for ${url}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > MAX_BYTES) throw new Error(`${url} is too large (${bytes.length} bytes).`)
  return bytesToDataUrl(bytes, response.headers.get("content-type")?.split(";")[0] || "application/octet-stream")
}

/** Asks the extension to fetch `url` for the page: it may fetch from other sites, which the page's own CORS rules would refuse. */
export interface FetchDataUrlMessage {
  type: "fetch-data-url"
  url: string
}
