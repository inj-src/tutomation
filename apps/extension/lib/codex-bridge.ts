import { createOpenAIOAuth } from "@openai-oauth/ai-sdk"
import { createOpenAIOAuthTransport, type OpenAIOAuthSession } from "@openai-oauth/core"

type JSONValue = null | string | number | boolean | JSONValue[] | { [key: string]: JSONValue }

import { freshCredentials } from "./chatgpt-auth"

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

async function models() {
  const response = await transport.request("/models")
  if (!response.ok) throw new Error(`Could not load ChatGPT models (${response.status}).`)
  const catalog = (await response.json()) as { data: { id: string }[] }
  return Response.json({
    data: catalog.data
      .filter(({ id }) => typeof id === "string" && !id.includes("image"))
      .map(({ id }) => ({ id: `openai/${id}`, name: id, type: "language" })),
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
  const model = request.headers.get("ai-language-model-id") ?? ""
  if (!/^openai\/[\w.-]{1,100}$/.test(model)) throw new Error(`Unsupported model "${model}".`)
  const modelId = model.slice("openai/".length)
  const body = (await request.json()) as Body
  const effort = body.reasoning ?? body.providerOptions?.openai?.reasoningEffort
  const result = await provider(modelId).doStream({
    // The gateway JSON carries image data URLs as strings; the provider wants URL objects.
    prompt: body.prompt.map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? message.content.map((part: Part) =>
            part.type === "file" && typeof part.data === "string" && part.data.startsWith("data:image/")
              ? { ...part, data: new URL(part.data) }
              : part,
          )
        : message.content,
    })) as never,
    // Tools run in this browser; only their definitions go to the model. No provider-run tools.
    tools: (body.tools ?? []).filter((tool) => tool?.type === "function") as never,
    toolChoice: body.toolChoice as never,
    maxOutputTokens: body.maxOutputTokens,
    temperature: body.temperature,
    topP: body.topP,
    abortSignal: request.signal,
    providerOptions: {
      openai: {
        // The pinned OpenAI adapter predates this model name and would drop its reasoning options.
        ...(modelId === "gpt-6-luna" ? { forceReasoning: true } : {}),
        ...body.providerOptions?.openai,
        // Codex requests are stateless: send earlier replies inline, not as stored references.
        store: false,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      },
    },
  })
  const encoder = new TextEncoder()
  const stream = result.stream.pipeThrough(
    new TransformStream<{ type: string }, Uint8Array>({
      transform(part, controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
      },
    }),
  )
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
