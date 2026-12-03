/**
 * Records a solve's whole turn for the dataset: each model request and reply
 * exactly as sent and received, and each tool call with its input and result.
 * Runs in the browser and in Node (Web Crypto, atob and fetch only); it has no
 * database code, so the extension can import it.
 *
 * Images in the requests are pulled out and stored once: each data URL becomes
 * `sha256:<hash>`, and the bytes go to `images`.
 */

export interface TraceImage {
  sha256: string
  mime: string
  bytes: Uint8Array
}

export interface TraceExchange {
  seq: number
  /** From the recorder's start. */
  atMs: number
  ms: number | null
  status: number | null
  url: string
  /** The request body, images replaced by `sha256:<hash>`. */
  request: unknown
  /** The completed response object when the stream had one, else the stream's text. */
  response: unknown
  /** The reply's headers (the plan's usage and rate-limit headers among them), cookies left out. */
  headers?: Record<string, string>
}

export interface TraceStep {
  seq: number
  kind: "tool" | "text" | "reasoning"
  name?: string
  input?: unknown
  output?: unknown
  isError?: boolean
  atMs: number
  ms?: number
}

export interface Trace {
  exchanges: TraceExchange[]
  steps: TraceStep[]
  /** The images the requests refer to, in order of first use. */
  images: TraceImage[]
}

/** The events of a libfx turn the recorder reads (a subset of `FxTurnEvent`). */
type TurnEvent =
  | { type: "text_delta" | "reasoning_delta"; delta: string }
  | { type: "tool_start"; id: string; name: string; input?: unknown; inputPreview?: string }
  | { type: "tool_end"; id: string; name: string; content?: string; isError: boolean }
  | { type: string }

type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

/** Longest reply text kept when a reply is not a stream with a completed response. */
const MAX_RAW = 500_000
const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.*)$/s

export async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0))

/** Replaces every image data URL in a JSON value with `sha256:<hash>`, adding the image to `seen`. */
export async function stripImages(value: unknown, seen: Map<string, TraceImage>): Promise<unknown> {
  if (typeof value === "string") {
    const match = DATA_URL.exec(value)
    if (!match) return value
    const bytes = fromBase64(match[2]!)
    const sha256 = await sha256Hex(bytes)
    if (!seen.has(sha256)) seen.set(sha256, { sha256, mime: match[1]!, bytes })
    return `sha256:${sha256}`
  }
  if (Array.isArray(value)) return Promise.all(value.map((v) => stripImages(v, seen)))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = await stripImages(v, seen)
    return out
  }
  return value
}

/**
 * The completed response from a Responses API stream. A stream cut before it completed (the solver's turn ends
 * at its finish tool) gives the response as created, with the output items that were done, and `cut: true`.
 * Anything else: the parsed JSON, else the text itself.
 */
export function parseReply(text: string): unknown {
  let completed: unknown
  let created: Record<string, unknown> | null = null
  const output: { index: number; item: unknown }[] = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    try {
      const event = JSON.parse(line.slice(5).trim()) as { type?: string; response?: Record<string, unknown>; item?: unknown; output_index?: number }
      if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") completed = event.response
      else if (event.type === "response.created" && event.response) created = event.response
      else if (event.type === "response.output_item.done") output.push({ index: event.output_index ?? output.length, item: event.item })
    } catch {}
  }
  if (completed !== undefined) return completed
  if (created) return { ...created, output: output.sort((a, b) => a.index - b.index).map((o) => o.item), cut: true }
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, MAX_RAW), truncated: text.length > MAX_RAW }
  }
}

/** Headers that carry a session or a secret are never kept. */
const SECRET_HEADER = /^(set-cookie|cookie|authorization|proxy-authorization)$/i

/** A reply's headers as a plain object, without the secret ones. */
export function headersOf(headers: Headers) {
  const kept: Record<string, string> = {}
  headers.forEach((value, name) => {
    if (!SECRET_HEADER.test(name)) kept[name] = value
  })
  return kept
}

export function createTraceRecorder(started = Date.now()) {
  const exchanges: TraceExchange[] = []
  const steps: TraceStep[] = []
  const images = new Map<string, TraceImage>()
  const pending: Promise<unknown>[] = []
  const tools = new Map<string, TraceStep>()
  /** Replies still being read, each with how to close its record early. */
  const open = new Map<TraceExchange, () => void>()
  let text: TraceStep | null = null
  let seq = 0

  async function bodyOf(input: Request | string | URL, init?: RequestInit) {
    let body: unknown = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
    // libfx hands its request bodies over as bytes copied out of WebAssembly memory.
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      const encoding = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("content-encoding")
      if (encoding) return { encoded: encoding, bytes: bytes.length }
      body = new TextDecoder().decode(bytes)
    }
    if (typeof body !== "string") return body === undefined ? null : { unreadable: Object.prototype.toString.call(body) }
    try {
      return JSON.parse(body) as unknown
    } catch {
      return { raw: body.slice(0, MAX_RAW) }
    }
  }

  return {
    /** Wraps the agent's fetch: every request and its reply are recorded, untouched. */
    fetch(inner: Fetch): Fetch {
      return async (input, init) => {
        const exchange: TraceExchange = {
          seq: exchanges.length,
          atMs: Date.now() - started,
          ms: null,
          status: null,
          url: String(input instanceof Request ? input.url : input),
          request: null,
          response: null,
        }
        exchanges.push(exchange)
        const body = bodyOf(input, init)
          .then((b) => stripImages(b, images))
          .then((b) => (exchange.request = b))
        pending.push(body.catch(() => {}))
        const response = await inner(input, init).catch((error: unknown) => {
          exchange.ms = Date.now() - started - exchange.atMs
          exchange.response = { fetchError: error instanceof Error ? error.message : String(error) }
          throw error
        })
        exchange.status = response.status
        exchange.headers = headersOf(response.headers)
        if (!response.body) {
          exchange.ms = Date.now() - started - exchange.atMs
          return response
        }
        // The reply is recorded as the agent reads it. A clone would not do: libfx aborts each request once it has
        // read enough (a turn ends at the solver's finish), which errors a clone before it is read.
        const decoder = new TextDecoder()
        let text = ""
        let settle!: () => void
        pending.push(new Promise<void>((resolve) => (settle = resolve)))
        const end = (how?: { readError?: string; cancelled?: boolean; unfinished?: boolean }) => {
          if (exchange.ms !== null) return
          exchange.ms = Date.now() - started - exchange.atMs
          text += decoder.decode()
          const reply = parseReply(text)
          exchange.response = how && reply && typeof reply === "object" ? { ...how, reply } : reply
          settle()
        }
        open.set(exchange, () => end({ unfinished: true }))
        const reader = response.body.getReader()
        const tapped = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (done) {
                end()
                controller.close()
                return
              }
              text += decoder.decode(value, { stream: true })
              controller.enqueue(value)
            } catch (error) {
              end({ readError: error instanceof Error ? error.message : String(error) })
              controller.error(error)
            }
          },
          cancel(reason) {
            end({ cancelled: true })
            return reader.cancel(reason)
          },
        })
        return new Response(tapped, { status: response.status, statusText: response.statusText, headers: response.headers })
      }
    },

    /** Feed it each event of the turn. */
    onEvent(event: TurnEvent) {
      const now = Date.now() - started
      if (event.type === "text_delta" || event.type === "reasoning_delta") {
        const kind = event.type === "text_delta" ? "text" : "reasoning"
        const delta = (event as { delta: string }).delta
        if (text?.kind !== kind) steps.push((text = { seq: seq++, kind, output: "", atMs: now }))
        text.output = String(text.output) + delta
        return
      }
      text = null
      if (event.type === "tool_start") {
        const e = event as Extract<TurnEvent, { type: "tool_start" }>
        const step: TraceStep = { seq: seq++, kind: "tool", name: e.name, input: e.input ?? { truncated: e.inputPreview }, atMs: now }
        steps.push(step)
        tools.set(e.id, step)
      } else if (event.type === "tool_end") {
        const e = event as Extract<TurnEvent, { type: "tool_end" }>
        const step = tools.get(e.id)
        if (!step) return
        step.output = e.content ?? null
        step.isError = e.isError
        step.ms = now - step.atMs
      }
    },

    /** Waits (up to 5 s) for the replies still being read, then returns the trace. */
    async finish(): Promise<Trace> {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([Promise.all(pending), new Promise((done) => (timer = setTimeout(done, 5_000)))])
      clearTimeout(timer)
      // A reply nobody read to its end keeps what was read of it.
      for (const [exchange, close] of open) if (exchange.ms === null) close()
      return { exchanges, steps, images: [...images.values()] }
    },
  }
}
