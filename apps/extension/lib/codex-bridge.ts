import { createOpenAIOAuth } from "@openai-oauth/ai-sdk"
import { createOpenAIOAuthTransport, type OpenAIOAuthSession } from "@openai-oauth/core"

type JSONValue = null | string | number | boolean | JSONValue[] | { [key: string]: JSONValue }

import { activity } from "./activity"
import { trimPrompt } from "./driver-context"
import { driverBusy } from "./driver-inbox"
import { logDriver, sendDriverCalls } from "./driver-link"
import { appendDriverCall, type DriverCall } from "./log"
import { failFastFetch, MODEL_REPLY_MS, NO_REPLY } from "./model-limits"
import { freshCredentials } from "./chatgpt-auth"

/**
 * The driver only navigates and runs a fixed command loop, so it is pinned to
 * a cheap model at low effort (gpt-6.1-terra since 2026-11-30; gpt-6.2-sol
 * before): whatever fx asks for (including a model remembered from `/model`),
 * every request through this bridge runs on it.
 */
export const DRIVER_MODEL = { id: "gpt-6.1-terra", effort: "low" } as const

/**
 * fx's WebAssembly terminal only speaks the AI Gateway protocol. This `fetch`
 * answers those requests from the teacher's ChatGPT plan instead, calling
 * Codex directly from the extension (host permissions allow it, unlike a web
 * page). Ported from hospital_v2's aiGateway.js, minus the server hop.
 */
const GATEWAY = "https://ai-gateway.vercel.sh"

async function session(): Promise<OpenAIOAuthSession> {
  const c = await freshCredentials()
  if (!c.accountId) throw new Error("The ChatGPT login has no account id. Sign in again.")
  return {
    accessToken: c.accessToken,
    accountId: c.accountId,
    refreshToken: c.refreshToken,
    expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : undefined,
  }
}

// A usage-limit answer fails at once instead of being waited out (model-limits.ts).
const transport = createOpenAIOAuthTransport({ auth: session, fetch: failFastFetch() })
const provider = createOpenAIOAuth(transport)

/** Only the driver model is offered, so `/model` cannot switch the driver to anything else. */
async function models() {
  return Response.json({
    data: [{ id: `openai/${DRIVER_MODEL.id}`, name: DRIVER_MODEL.id, type: "language" }],
  })
}

type Part = { type: string; data?: unknown }
type Message = { role: string; content: unknown }
type Body = {
  prompt: Message[]
  tools?: { type?: string }[]
  toolChoice?: unknown
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  reasoning?: string
  providerOptions?: { openai?: Record<string, JSONValue> }
}

async function languageModel(request: Request) {
  const modelId = DRIVER_MODEL.id
  const body = (await request.json()) as Body
  // A turn starts with the teacher's (or a [tutomation]) message; later requests in it end with tool results.
  const last = body.prompt.at(-1)
  if (last?.role === "user") logDriver("user", textOf(last.content))
  let reply = ""
  let reasoning = ""
  // The stream's parts other than text and reasoning deltas (tool calls, finish and usage, response metadata), for the dataset.
  const parts: unknown[] = []
  const started = Date.now()
  const idle = driverBusy()
  let answering = false
  const tick = setInterval(() => {
    if (!answering) activity.set(`driver: waiting for the model ${Math.round((Date.now() - started) / 1000)}s`)
  }, 1_000)
  // No first output in time (the plan's usage limit): the request is cut and fx is told why.
  const cut = new AbortController()
  let firstAt: number | null = null
  const deadline = setTimeout(() => firstAt === null && cut.abort(), MODEL_REPLY_MS)
  const prompt = trimPrompt(body.prompt)
  const call: DriverCall = { at: new Date(started).toISOString(), model: `${modelId}-${DRIVER_MODEL.effort}`, messages: body.prompt.length, sent: prompt.length, firstOutputMs: null, ms: 0, tokens: null }
  let recorded = false
  const record = (error?: string) => {
    if (recorded) return
    recorded = true
    call.ms = Date.now() - started
    call.firstOutputMs = firstAt === null ? null : firstAt - started
    if (error) call.error = error
    logDriver("call", JSON.stringify(call))
    void appendDriverCall(call).catch(() => {})
    sendDriverCalls([
      {
        ...call,
        request: { prompt, tools: body.tools, toolChoice: body.toolChoice, maxOutputTokens: body.maxOutputTokens, temperature: body.temperature, topP: body.topP, reasoning: body.reasoning, providerOptions: body.providerOptions, effort: DRIVER_MODEL.effort },
        response: { text: reply, reasoning, parts },
      },
    ])
  }
  const done = () => {
    clearInterval(tick)
    clearTimeout(deadline)
    activity.set(null)
    idle()
  }
  const why = (error: unknown) => (cut.signal.aborted && !request.signal.aborted ? NO_REPLY : error instanceof Error ? error.message : String(error))
  let result: Awaited<ReturnType<ReturnType<typeof provider>["doStream"]>>
  try {
    result = await provider(modelId).doStream({
      // The gateway JSON carries image data URLs as strings; the provider wants URL objects.
      // Old batch turns are left out (driver-context.ts), so a long batch costs no more per request than a short one.
      prompt: prompt.map((message) => ({
        ...message,
        content: Array.isArray(message.content)
          ? message.content.map((part: Part) =>
              part.type === "file" && typeof part.data === "string" && part.data.startsWith("data:image/") ? { ...part, data: new URL(part.data) } : part,
            )
          : message.content,
      })) as never,
      // Tools run in this browser; only their definitions go to the model. No provider-run tools.
      tools: (body.tools ?? []).filter((tool) => tool?.type === "function") as never,
      toolChoice: body.toolChoice as never,
      maxOutputTokens: body.maxOutputTokens,
      temperature: body.temperature,
      topP: body.topP,
      abortSignal: AbortSignal.any([request.signal, cut.signal]),
      providerOptions: {
        openai: {
          // The pinned OpenAI adapter predates this model name and would drop its reasoning options.
          forceReasoning: true,
          ...body.providerOptions?.openai,
          // Codex requests are stateless: send earlier replies inline, not as stored references.
          store: false,
          reasoningEffort: DRIVER_MODEL.effort,
          // One conversation, one cache key: without it each request may land on a server that never saw
          // the conversation, and about one in five driver calls was read without any cache.
          promptCacheKey: `tutomation-driver-${modelId}`,
        },
      },
    })
  } catch (error) {
    done()
    record(why(error))
    // A refusal or a cut request ends the turn with the reason, which fx shows; a thrown error would be retried.
    if (request.signal.aborted) throw error
    return new Response(`data: ${JSON.stringify({ type: "error", error: why(error) })}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  const encoder = new TextEncoder()
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, part: unknown) =>
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
  const reader = result.stream.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (;;) {
          const { done: finished, value: part } = await reader.read()
          if (finished) break
          if (firstAt === null && part.type !== "stream-start" && part.type !== "response-metadata") firstAt = Date.now()
          if (part.type === "finish") {
            const u = (part as { usage?: { inputTokens?: { total?: number; cacheRead?: number }; outputTokens?: { total?: number; reasoning?: number } } }).usage
            if (u) call.tokens = { input: u.inputTokens?.total ?? null, cacheRead: u.inputTokens?.cacheRead ?? null, output: u.outputTokens?.total ?? null, reasoning: u.outputTokens?.reasoning ?? null }
          }
          const delta = (part as { delta?: string; textDelta?: string }).delta ?? (part as { textDelta?: string }).textDelta ?? ""
          if (part.type === "text-delta") reply += delta
          else if (part.type === "reasoning-delta") reasoning += delta
          else if (part.type !== "tool-input-delta" && part.type !== "raw") parts.push(part)
          if (part.type === "text-delta" || part.type.startsWith("tool-")) {
            answering = true
            activity.set(null)
          }
          send(controller, part)
        }
      } catch (error) {
        // A failed request ends with an error fx can show.
        const message = why(error)
        record(message)
        if (!request.signal.aborted) send(controller, { type: "error", error: message })
      } finally {
        logDriver("reply", reply)
        record()
        done()
        controller.close()
      }
    },
    cancel() {
      done()
      void reader.cancel()
    },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

/** The plain text of a prompt message, for the dev log. */
const textOf = (content: unknown) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p: Part & { text?: string }) => (p.type === "text" ? (p.text ?? "") : "")).join("") : ""

/** The `fetch` given to fx: gateway model calls go to ChatGPT; nothing else is allowed. */
export async function codexFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.origin !== GATEWAY) throw new Error(`Blocked request to ${url.origin}: only ChatGPT is used.`)
  if (request.method === "GET" && ["/coding-agent/v1/models", "/v1/models"].includes(url.pathname)) return models()
  if (request.method === "POST" && /^\/v[34]\/ai\/language-model$/.test(url.pathname)) return languageModel(request)
  throw new Error(`Unsupported AI Gateway request: ${request.method} ${url.pathname}`)
}
