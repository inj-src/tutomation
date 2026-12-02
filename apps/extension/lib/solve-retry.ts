import { activity } from "./activity"
import { LIMIT_MAX_WAIT_MS, LIMIT_RETRY_MS, ModelLimitError } from "./model-limits"

/** A failed solve of one script (a model error, a dropped stream) is tried again after these waits, then the batch stops. */
export const SOLVE_RETRY_MS = [15_000, 60_000]

interface Batch {
  signal: AbortSignal
  /** `batch stop` was asked: waits end early. */
  stopAsked: () => boolean
  /** Filled in for the batch's report. */
  waited: { ms: number; times: number; retries: number }
}

/** Waits `ms`, waking early for `batch stop` (checked each 5 s) or the job's abort. Resolves to how long it waited. */
async function pause(ms: number, { signal, stopAsked }: Batch) {
  const started = Date.now()
  while (Date.now() - started < ms && !stopAsked()) {
    signal.throwIfAborted()
    await new Promise((r) => setTimeout(r, Math.min(5_000, ms - (Date.now() - started))))
  }
  return Date.now() - started
}

/**
 * A batch survives the model's failures with the script still open (held, as it would be at a STOP):
 * - At the ChatGPT plan's usage limit, or while OpenAI's servers are overloaded, it waits for the time the server gave (or LIMIT_RETRY_MS), then
 *   grades the script, so an overnight batch carries on by itself; after LIMIT_MAX_WAIT_MS in all it gives up.
 * - Any other failure is usually one bad reply: the script is solved again after each of SOLVE_RETRY_MS.
 *   A script that fails every time stops the batch, with the last error.
 */
export async function solveThroughFailures<T>(solve: () => Promise<T>, batch: Batch): Promise<T | "stopped"> {
  const { signal, waited } = batch
  for (let failures = 0; ; ) {
    try {
      return await solve()
    } catch (error) {
      if (signal.aborted) throw error
      if (!(error instanceof ModelLimitError)) {
        if (failures >= SOLVE_RETRY_MS.length) throw error
        const ms = SOLVE_RETRY_MS[failures++]!
        waited.retries++
        const why = (error instanceof Error ? error.message : String(error)).slice(0, 120)
        activity.set(`batch: the solve failed (${why}); trying again in ${ms / 1000}s (${failures} of ${SOLVE_RETRY_MS.length})`)
        await pause(ms, batch)
        if (batch.stopAsked()) return "stopped"
        continue
      }
      if (waited.ms >= LIMIT_MAX_WAIT_MS) throw error
      const until = Math.max(Date.now() + 60_000, (error.resetAt ?? Date.now() + LIMIT_RETRY_MS) + 30_000)
      const ms = Math.min(until - Date.now(), LIMIT_MAX_WAIT_MS - waited.ms)
      waited.times++
      const at = error.reason === "overloaded" ? "OpenAI's servers are overloaded" : "at the ChatGPT usage limit"
      activity.set(`batch: ${at}, trying again at ${new Date(Date.now() + ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`)
      waited.ms += await pause(ms, batch)
      if (batch.stopAsked()) return "stopped"
    }
  }
}
