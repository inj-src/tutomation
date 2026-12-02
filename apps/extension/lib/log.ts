/**
 * One line per reviewed script: what the solver said and what the teacher
 * decided. Kept in `chrome.storage.local`; the dev build also sends each line to
 * the runs server, for the training dataset (dev/runs-server.ts).
 */
import { RUNS_URL } from "../dev/runs-url"
import { sendDriverCalls } from "./driver-link"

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
  /** Measurements for later decisions about speed and cost (entries from 2026-11-30 on). */
  model?: string
  zoomOffered?: boolean
  /** The solver's tokens for this script, summed over its model calls. */
  tokens?: { input: number; cacheRead: number; output: number; reasoning: number }
  /** Solver model calls for this script (a zoom or a sent-back annotate adds one). */
  modelCalls?: number
  /** Scraping the tab (page images and, unless cached, the question photo), solving, and the review and submit. */
  scrapeMs?: number | null
  solveMs?: number | null
  /** Waiting for the teacher's decision in the review (0 in yolo mode). */
  reviewMs?: number
  /** Sending the marks until the portal answered with the next script. */
  submitMs?: number | null
  /** Who moved on to this script: the `batch` loop or the driver model. */
  via?: "batch" | "driver"
  /** From the previous submit (or the batch's start) to this one: the whole cost of one script. */
  cycleMs?: number | null
}

/** One driver model request, as the bridge sent it (entries from 2026-11-30 on). */
export interface DriverCall {
  at: string
  model: string
  /** Messages fx sent, and how many went to the model after trimming old turns and steps. */
  messages: number
  sent: number
  firstOutputMs: number | null
  ms: number
  tokens: { input: number | null; cacheRead: number | null; output: number | null; reasoning: number | null } | null
  error?: string
}

const DRIVER_KEY = "driver-calls"
const MAX_DRIVER_CALLS = 3000

/** Kept like the decision log, so the driver's share of the plan's usage can be measured. */
export async function appendDriverCall(call: DriverCall) {
  const calls = ((await browser.storage.local.get(DRIVER_KEY))[DRIVER_KEY] as DriverCall[] | undefined) ?? []
  await browser.storage.local.set({ [DRIVER_KEY]: [...calls, call].slice(-MAX_DRIVER_CALLS) })
}

/** Dev build only: sends the kept driver calls once, so calls from before the dataset existed reach it too (without their requests). */
export async function sendDriverCallLog() {
  sendDriverCalls(((await browser.storage.local.get(DRIVER_KEY))[DRIVER_KEY] as DriverCall[] | undefined) ?? [])
}

export async function appendLog(entry: LogEntry) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  await browser.storage.local.set({ [KEY]: [...log, entry].slice(-MAX_ENTRIES) })
  sendDecisions([entry])
}

const DECISIONS_URL = RUNS_URL.replace(/\/runs$/, "/decisions")

/** Dev build only: the runs server saves decision log lines to the dataset; lines it has are skipped. Quiet when it is not running. */
function sendDecisions(entries: LogEntry[]) {
  if (!import.meta.env.DEV || !entries.length) return
  void fetch(DECISIONS_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(entries), signal: AbortSignal.timeout(10_000) }).catch(() => {})
}

/** Dev build only: sends the whole decision log once, so lines from before the dataset existed reach it too. */
export async function sendDecisionLog() {
  sendDecisions(((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? [])
}

export async function readLog(limit: number) {
  const log = ((await browser.storage.local.get(KEY))[KEY] as LogEntry[] | undefined) ?? []
  return log.slice(-limit)
}
