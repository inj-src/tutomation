/**
 * fx gives every shell command a deadline (30 s by default) and aborts it
 * after. Solving and waiting for the teacher take longer, so they run as jobs
 * that outlive the command: the command returns just before the deadline with
 * a "still running" answer, and running it again re-attaches to the same job.
 */
const deadline = { at: Number.POSITIVE_INFINITY }
const jobs = new Map<string, { promise: Promise<unknown>; controller: AbortController }>()

/** How long before fx's deadline a command answers, so the answer still reaches fx. */
export const DEADLINE_MARGIN_MS = 3_000

/** Set before each command from fx's `timeoutMs`; `undefined` means no deadline (tests). */
export function setCommandDeadline(timeoutMs: number | undefined, now = Date.now()) {
  deadline.at = timeoutMs ? now + timeoutMs : Number.POSITIVE_INFINITY
}

/** Stops every running job (the script they belong to was let go). */
export function cancelJobs() {
  for (const job of jobs.values()) job.controller.abort()
  jobs.clear()
}

/**
 * Runs `start` once per `key` and waits for it until shortly before the
 * command's deadline. If it is not done by then, returns `stillRunning()`;
 * the job keeps going and the next call with the same key waits for it again.
 */
export async function outlast<T>(key: string, start: (signal: AbortSignal) => Promise<T>, stillRunning: () => T): Promise<T> {
  let job = jobs.get(key) as { promise: Promise<T>; controller: AbortController } | undefined
  if (!job) {
    const controller = new AbortController()
    job = { promise: start(controller.signal), controller }
    jobs.set(key, job)
    // A job that fails is reported once, to whoever is waiting, then forgotten.
    job.promise.catch(() => {})
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = Symbol("timed out")
  // No deadline: just wait. (setTimeout(Infinity) would fire after 1 ms.)
  const giveUp = Number.isFinite(deadline.at)
    ? new Promise<typeof timedOut>((resolve) => (timer = setTimeout(() => resolve(timedOut), Math.max(1_000, deadline.at - Date.now() - DEADLINE_MARGIN_MS))))
    : new Promise<never>(() => {})
  try {
    const result = await Promise.race([job.promise, giveUp])
    if (result === timedOut) return stillRunning()
    jobs.delete(key)
    return result
  } catch (error) {
    jobs.delete(key)
    throw error
  } finally {
    clearTimeout(timer)
  }
}
