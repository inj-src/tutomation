/**
 * One line per reviewed script: what the solver said and what the teacher
 * decided, with their comment. These comments are the feedback set for
 * tuning the solver later. Kept in `chrome.storage.local`.
 */
const KEY = "decision-log"
const MAX_ENTRIES = 5000

export interface LogEntry {
  at: string
  scriptId: string
  entry: string
  maxMarks: number
  solverMarks: number
  marks: number
  decision: "approve" | "resolve" | "skip"
  comment: string
  confidence: number
  flags: string[]
  solveSeconds: number
  /** True while submit is a stub: approved marks were not sent to the portal. */
  stub: boolean
}

export async function appendLog(entry: LogEntry) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  await browser.storage.local.set({ [KEY]: [...log, entry].slice(-MAX_ENTRIES) })
}

export async function readLog(limit: number) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  return log.slice(-limit)
}
