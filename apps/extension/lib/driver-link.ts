/**
 * Dev build only: the driver link to the runs server (see dev/runs-server.ts).
 * What the driver runs and says is logged to `runs/driver-log.jsonl`, and
 * nudges posted there by a local watcher are typed into the terminal as the
 * teacher would type them. Quiet when the server is not running.
 */
import { stripImages, type TraceImage } from "@repo/dataset/trace"

import { RUNS_URL } from "../dev/runs-url"

const BASE = RUNS_URL.replace(/\/runs$/, "/driver")
const POLL_MS = 5_000

export function logDriver(kind: string, text: string) {
  if (!import.meta.env.DEV || !text.trim()) return
  void fetch(`${BASE}/log`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ at: new Date().toISOString(), kind, text: text.slice(0, 8000) }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {})
}

const toBase64 = (bytes: Uint8Array) => {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/**
 * Sends driver calls to the training dataset, each with its request and reply when it has them.
 * Image data URLs in a request become `sha256:<hash>`, and each image is sent once beside it.
 */
export function sendDriverCalls(calls: object[]) {
  if (!import.meta.env.DEV || !calls.length) return
  const seen = new Map<string, TraceImage>()
  void stripImages(calls, seen)
    .then((stripped) => {
      const images = [...seen.values()].map((i) => ({ sha256: i.sha256, mime: i.mime, data: toBase64(i.bytes) }))
      return fetch(`${BASE}/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ calls: stripped, images }),
        signal: AbortSignal.timeout(20_000),
      })
    })
    .catch(() => {})
}

/** Polls for nudges and hands each to `type`; returns a function that stops polling. */
export function pollNudges(type: (text: string) => void): () => void {
  if (!import.meta.env.DEV) return () => {}
  const timer = setInterval(() => {
    fetch(`${BASE}/nudge`, { signal: AbortSignal.timeout(3_000) })
      .then((response) => (response.ok ? (response.json() as Promise<string[]>) : []))
      .then((texts) => texts.forEach(type))
      .catch(() => {})
  }, POLL_MS)
  return () => clearInterval(timer)
}
