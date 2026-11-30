/**
 * fx gives every shell command a deadline (30 s, which the driver cannot
 * raise) and aborts it after. Grading and the teacher's review take longer,
 * so they run as jobs that outlive the command. The command waits until just
 * before the deadline: if the job is done it answers with the result;
 * otherwise it answers "still running" and, when the job finishes, the result
 * goes to `onLate` (which tells the driver). Running the command again
 * re-attaches to the same job instead of starting over.
 */
const deadline = { at: Number.POSITIVE_INFINITY }

interface Job {
  promise: Promise<unknown>
  controller: AbortController
  /** Set while nobody is waiting: where the result goes when it arrives. */
  late?: (outcome: { result: unknown } | { error: unknown }) => void
}

const jobs = new Map<string, Job>()

/** How long before fx's deadline a command answers, so the answer still reaches fx. */
export const DEADLINE_MARGIN_MS = 3_000

/** Set before each command from fx's `timeoutMs`; `undefined` means no deadline (tests). */
export function setCommandDeadline(timeoutMs: number | undefined, now = Date.now()) {
  deadline.at = timeoutMs ? now + timeoutMs : Number.POSITIVE_INFINITY
}

/** Keys of the jobs still running (a `submit:` one means a review is waiting for the teacher). */
export const activeJobs = () => [...jobs.keys()]

/** Stops every running job but `keep` (the script they belong to was let go). Nobody is told. */
export function cancelJobs(keep?: string) {
  for (const [key, job] of jobs) {
    if (key === keep) continue
    job.late = undefined
    job.controller.abort()
    jobs.delete(key)
  }
}

/**
 * Runs `start` once per `key` and waits for it until shortly before the
 * command's deadline. If it is not done by then, returns `stillRunning()` and
 * hands the eventual outcome to `onLate`, unless a later call with the same
 * key is waiting for it by then.
 */
export async function outlast<T>(
  key: string,
  start: (signal: AbortSignal) => Promise<T>,
  stillRunning: () => T,
  onLate?: (outcome: { result: T } | { error: unknown }) => void,
): Promise<T> {
  let job = jobs.get(key)
  if (!job) {
    const controller = new AbortController()
    const created: Job = { promise: start(controller.signal), controller }
    const deliver = (outcome: { result: unknown } | { error: unknown }) => {
      if (!created.late || jobs.get(key) !== created) return
      jobs.delete(key)
      created.late(outcome)
    }
    created.promise.then(
      (result) => deliver({ result }),
      (error: unknown) => deliver({ error }),
    )
    jobs.set(key, created)
    job = created
  }
  // Someone is waiting now; they get the result, not `onLate`.
  job.late = undefined

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = Symbol("timed out")
  // No deadline: just wait. (setTimeout(Infinity) would fire after 1 ms.)
  const giveUp = Number.isFinite(deadline.at)
    ? new Promise<typeof timedOut>((resolve) => (timer = setTimeout(() => resolve(timedOut), Math.max(1_000, deadline.at - Date.now() - DEADLINE_MARGIN_MS))))
    : new Promise<never>(() => {})
  try {
    const result = await Promise.race([job.promise as Promise<T>, giveUp])
    if (result === timedOut) {
      job.late = onLate as Job["late"]
      return stillRunning()
    }
    jobs.delete(key)
    return result
  } catch (error) {
    jobs.delete(key)
    throw error
  } finally {
    clearTimeout(timer)
  }
}
