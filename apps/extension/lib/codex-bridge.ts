import { createOpenAIOAuth } from "@openai-oauth/ai-sdk"
import { createOpenAIOAuthTransport, type OpenAIOAuthSession } from "@openai-oauth/core"

type JSONValue = null | string | number | boolean | JSONValue[] | { [key: string]: JSONValue }

import { activity } from "./activity"
import { freshCredentials } from "./chatgpt-auth"

/**
 * The driver only navigates and decides, so it is pinned to the fast model:
 * whatever fx asks for (including a model remembered from `/model`), every
 * request through this bridge runs on it. The solver does not use the bridge.
 */
export const DRIVER_MODEL = { id: "gpt-6-luna", effort: "medium" } as const
/** A request that streams nothing back for this long is treated as stalled. */
const STALL_MS = 120_000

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

const transport = createOpenAIOAuthTransport({ auth: session })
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
  const stalled = new AbortController()
  const started = Date.now()
  let lastPart = started
  let answering = false
  const tick = setInterval(() => {
    const quiet = Date.now() - lastPart
    if (quiet > STALL_MS) stalled.abort()
    else if (!answering) activity.set(`driver: waiting for the model ${Math.round((Date.now() - started) / 1000)}s`)
  }, 1_000)
  const done = () => {
    clearInterval(tick)
    activity.set(null)
  }
  let result: Awaited<ReturnType<ReturnType<typeof provider>["doStream"]>>
  try {
    result = await provider(modelId).doStream({
      // The gateway JSON carries image data URLs as strings; the provider wants URL objects.
      prompt: body.prompt.map((message) => ({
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
      abortSignal: AbortSignal.any([request.signal, stalled.signal]),
      providerOptions: {
        openai: {
          // The pinned OpenAI adapter predates this model name and would drop its reasoning options.
          forceReasoning: true,
          ...body.providerOptions?.openai,
          // Codex requests are stateless: send earlier replies inline, not as stored references.
          store: false,
          reasoningEffort: DRIVER_MODEL.effort,
        },
      },
    })
  } catch (error) {
    done()
    throw error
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
          lastPart = Date.now()
          if (part.type === "text-delta" || part.type.startsWith("tool-")) {
            answering = true
            activity.set(null)
          }
          send(controller, part)
        }
      } catch (error) {
        // A stalled or failed request ends with an error fx can show, never a silent hang.
        const message = stalled.signal.aborted
          ? `The model sent nothing for ${STALL_MS / 1000}s, so the request was stopped. Retry.`
          : error instanceof Error
            ? error.message
            : String(error)
        if (!request.signal.aborted) send(controller, { type: "error", error: message })
      } finally {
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

/** The `fetch` given to fx: gateway model calls go to ChatGPT; nothing else is allowed. */
export async function codexFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.origin !== GATEWAY) throw new Error(`Blocked request to ${url.origin}: only ChatGPT is used.`)
  if (request.method === "GET" && ["/coding-agent/v1/models", "/v1/models"].includes(url.pathname)) return models()
  if (request.method === "POST" && /^\/v[34]\/ai\/language-model$/.test(url.pathname)) return languageModel(request)
  throw new Error(`Unsupported AI Gateway request: ${request.method} ${url.pathname}`)
}
