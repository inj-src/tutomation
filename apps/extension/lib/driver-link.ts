/**
 * Dev build only: the driver link to the runs server (see dev/runs-server.ts).
 * What the driver runs and says is logged to `runs/driver-log.jsonl`, and
 * nudges posted there by a local watcher are typed into the terminal as the
 * teacher would type them. Quiet when the server is not running.
 */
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
