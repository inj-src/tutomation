/**
 * The solver starts a fresh agent for every script, and libfx gives each one a new random `session-id`.
 * Live, a script's first request found only the instructions in the cache (3,328 tokens), and only half
 * the time; never the question picture, although libfx sends the same bytes up to the student's page
 * for every script of a question. A `prompt_cache_key` and `session-id` shared by every script of a
 * question send them to the same cache. Nothing else is shared: each script is still its own conversation.
 */

/** A short, stable key for a question: the model and a digest of its reference picture. */
export async function questionCacheKey(model: string, reference: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", reference as BufferSource))
  const hex = [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `tutomation-solver-${model}-${hex}`
}

/** A `fetch` that adds `key` to every Responses API request (POST …/responses with a JSON body). */
export function withPromptCacheKey(base: typeof fetch, key: string): typeof fetch {
  return mapResponses(base, (body, headers) => {
    headers.set("session-id", key)
    return { ...body, prompt_cache_key: key }
  })
}

export const REFERENCE_BOUNDARY = "[End of question reference]"

/** libfx groups a turn's blocks in one user message and can join its text blocks ahead of the images. */
export function withReferenceFirst(base: typeof fetch, hasReferenceImage: boolean): typeof fetch {
  return mapResponses(base, (body) => {
    if (!Array.isArray(body.input)) return body
    type Block = { type: string; text?: string }
    const messages = body.input as { role?: string; content?: Block[] }[]
    const index = messages.findIndex((item) => item.role === "user")
    const user = messages[index]
    if (!Array.isArray(user?.content)) return body
    const textIndex = user.content.findIndex((block) => block.type === "input_text" && block.text?.startsWith("Maximum marks for this question:"))
    const text = user.content[textIndex]?.text
    const boundary = text?.indexOf(REFERENCE_BOUNDARY) ?? -1
    if (text === undefined || boundary < 0) return body
    const imageIndex = hasReferenceImage ? user.content.findIndex((block) => block.type === "input_image") : -1
    if (hasReferenceImage && imageIndex < 0) throw new Error("The reference image is missing from the Responses request")
    const reference = [{ type: "input_text", text: text.slice(0, boundary).trimEnd() }]
    const script = user.content.filter((_, i) => i !== textIndex && i !== imageIndex)
    const scriptText = text.slice(boundary + REFERENCE_BOUNDARY.length).trim()
    if (scriptText) script.unshift({ type: "input_text", text: scriptText })
    return {
      ...body,
      input: [
        ...messages.slice(0, index),
        { ...user, content: imageIndex >= 0 ? [...reference, user.content[imageIndex]] : reference },
        { ...user, content: script },
        ...messages.slice(index + 1),
      ],
    }
  })
}

function mapResponses(base: typeof fetch, map: (body: Record<string, unknown>, headers: Headers) => Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/responses") || !request.headers.get("content-type")?.includes("json")) {
      return base(request)
    }
    let body: unknown
    try {
      body = JSON.parse(await request.clone().text())
    } catch {
      return base(request)
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return base(request)
    const headers = new Headers(request.headers)
    const mapped = map(body as Record<string, unknown>, headers)
    if (mapped === body) return base(request)
    headers.delete("content-length")
    return base(new Request(request, { method: "POST", headers, body: JSON.stringify(mapped) }))
  }
}
