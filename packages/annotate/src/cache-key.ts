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
    headers.set("session-id", key)
    return base(new Request(request, { headers, body: JSON.stringify({ ...body, prompt_cache_key: key }) }))
  }
}
