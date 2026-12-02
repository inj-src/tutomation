/**
 * The driver and the solver share the teacher's ChatGPT plan. At its usage
 * limit a model request does not fail: it waits, once for 89 minutes, and
 * the batch stood still all that time. So every model call here gets a
 * deadline for its first output, and a "usage limit" answer is an error at
 * once, with the reset time the server gives.
 */

/** How long a model call may go without starting its answer. A slow solve takes ~30 s. */
export const MODEL_REPLY_MS = 120_000

/** Rate limits with a short wait are retried as usual; anything longer is reported at once. */
const SHORT_RETRY_S = 30

export class ModelLimitError extends Error {
  override name = "ModelLimitError"
  /** When the server says the limit resets (epoch ms), if it said. */
  constructor(
    message: string,
    readonly resetAt?: number,
    /** The plan's usage limit, or OpenAI's servers turning requests away for a while. */
    readonly reason: "limit" | "overloaded" = "limit",
  ) {
    super(message)
  }
}

/** Server errors that pass with time: the request is fine, it only has to wait. */
const BUSY_CODES = new Set(["server_is_overloaded", "service_unavailable_error", "rate_limit_exceeded", "slow_down"])
/** How long to wait for overloaded servers that gave no retry-after. */
const OVERLOADED_WAIT_MS = 5 * 60_000

/**
 * A failed model reply that only says "come back later". libfx reports any failed reply as a bare
 * ModelError, so the solver's trace (the replies as received) is read for the server's own error.
 */
export function serverRefusal(trace: { exchanges: { response: unknown }[] }): ModelLimitError | null {
  for (const exchange of [...trace.exchanges].reverse()) {
    const response = exchange.response as { reply?: unknown; error?: unknown } | null
    const reply = (response && typeof response === "object" && "reply" in response ? response.reply : response) as { error?: unknown } | null
    const error = reply && typeof reply === "object" ? (reply.error as { type?: string; code?: string; message?: string; headers?: Record<string, string> } | null | undefined) : null
    if (!error || typeof error !== "object") continue
    if (!BUSY_CODES.has(error.code ?? "") && !BUSY_CODES.has(error.type ?? "")) return null
    const afterMs = Number(error.headers?.["retry-after-ms"]) || Number(error.headers?.["retry-after"]) * 1000 || OVERLOADED_WAIT_MS
    return new ModelLimitError(`OpenAI's servers turned the request away (${error.code ?? error.type}): ${error.message ?? "try again later"}`, Date.now() + afterMs, "overloaded")
  }
  return null
}

/** The server's own words for a refused request, e.g. "You've hit your usage limit ... try again at 8:40 AM." */
async function limitError(response: Response) {
  const text = await response.text().catch(() => "")
  let said = text
  let resetsIn: number | undefined
  try {
    const body = JSON.parse(text) as { error?: { message?: string; resets_in_seconds?: number }; detail?: string }
    said = body.error?.message ?? body.detail ?? text
    resetsIn = body.error?.resets_in_seconds
  } catch {
    // Not JSON: the text as it came.
  }
  const reset = resetsIn ? ` It resets at ${new Date(Date.now() + resetsIn * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : ""
  return new ModelLimitError(
    `ChatGPT refused the request (HTTP ${response.status}): ${said.replace(/\s+/g, " ").trim().slice(0, 300) || "no reason given"}.${reset}`,
    resetsIn ? Date.now() + resetsIn * 1000 : undefined,
  )
}

/** A `fetch` that turns a usage-limit or long rate-limit answer into an immediate `ModelLimitError`. */
export function failFastFetch(base: typeof fetch = (...args) => fetch(...args)): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init)
    if (response.status !== 429) return response
    const retryAfter = Number(response.headers.get("retry-after"))
    if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= SHORT_RETRY_S) return response
    throw await limitError(response)
  }
}

/** Said when a model call started no answer in time. */
export const NO_REPLY = `The model did not start answering within ${MODEL_REPLY_MS / 60_000} minutes; the ChatGPT plan's usage limit is the usual cause.`

/** How long a batch waits at the limit when the server gave no reset time, before it tries again. */
export const LIMIT_RETRY_MS = 10 * 60_000
/** A batch gives up waiting for the limit after this long in all. */
export const LIMIT_MAX_WAIT_MS = 6 * 60 * 60_000
