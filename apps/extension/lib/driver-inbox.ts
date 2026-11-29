/**
 * Messages from the extension to the driver, delivered as if typed into the
 * fx terminal. Used when a long job (grading, the teacher's review) finishes
 * after the command that started it has already answered: the driver ends its
 * turn and is woken by the result instead of having to poll.
 *
 * A message is only sent when the driver is idle (no model request and no
 * command running for a moment), so it never cuts into a turn.
 */
import { logDriver } from "./driver-link"

type Writer = (data: string) => void

const queue: string[] = []
let writer: Writer | null = null
let busy = 0
let idleSince = Date.now()
let timer: ReturnType<typeof setTimeout> | null = null

/** How long the driver must have been idle before a message is typed in. */
const IDLE_MS = 500

/** Brackets a model request or a command: the driver is busy while any is open. */
export function driverBusy(): () => void {
  busy++
  let ended = false
  return () => {
    if (ended) return
    ended = true
    busy--
    if (busy === 0) {
      idleSince = Date.now()
      schedule()
    }
  }
}

/** The running terminal registers how to type into it (and unregisters with null). */
export function attachDriver(next: Writer | null) {
  writer = next
  schedule()
}

/** Queues a message for the driver. It is one line: fx sends on the first newline. */
export function tellDriver(text: string) {
  queue.push(`[tutomation] ${text.replace(/\s*\n+\s*/g, " ").trim()}`)
  schedule()
}

/** Queues a line as if the teacher typed it (dev nudges from the driver link). */
export function nudgeDriver(text: string) {
  queue.push(text.replace(/\s*\n+\s*/g, " ").trim())
  schedule()
}

/** Drops messages not yet delivered (their script was let go). */
export function forgetDriverMessages() {
  queue.length = 0
  schedule()
}

function schedule() {
  if (timer) clearTimeout(timer)
  timer = null
  if (!queue.length || !writer) return
  const wait = busy > 0 ? IDLE_MS : Math.max(0, IDLE_MS - (Date.now() - idleSince))
  timer = setTimeout(() => {
    timer = null
    if (busy > 0 || !writer || Date.now() - idleSince < IDLE_MS) return schedule()
    const message = queue.shift()!
    logDriver("typed", message)
    writer(`${message}\r`)
    // The message starts a turn; anything else queued waits for the next idle moment.
    idleSince = Date.now()
    schedule()
  }, wait)
}
