/**
 * One line per reviewed script: what the solver said and what the teacher
 * decided. Kept in `chrome.storage.local`.
 */
const KEY = "decision-log"
const MAX_ENTRIES = 5000

export interface LogEntry {
  at: string
  scriptId: string
  entry: string
  maxMarks: number
  solverMarks: number
  decision: "approve" | "resolve" | "skip"
  confidence: number
  flags: string[]
  solveSeconds: number
  /** The portal confirmed the marks were saved. Older entries (submit was a stub then) have `stub: true` instead. */
  submitted: boolean
  /** Approved by yolo mode, without the review dialog. */
  auto: boolean
  /** Seconds between the portal opening the script and the submit. */
  secondsOpen?: number | null
}

export async function appendLog(entry: LogEntry) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  await browser.storage.local.set({ [KEY]: [...log, entry].slice(-MAX_ENTRIES) })
}

export async function readLog(limit: number) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  return log.slice(-limit)
}
