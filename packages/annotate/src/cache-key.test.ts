import { describe, expect, it } from "vitest"

import { questionCacheKey, withPromptCacheKey } from "./cache-key"

const RESPONSES = "https://chatgpt.com/backend-api/codex/responses"

function capture() {
  const seen: Request[] = []
  const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init))
    return new Response("ok")
  }) as typeof fetch
  return { seen, base }
}

describe("withPromptCacheKey", () => {
  it("adds the key to a Responses request's body and session header, keeping the rest", async () => {
    const { seen, base } = capture()
    await withPromptCacheKey(base, "k1")(RESPONSES, { method: "POST", headers: { "content-type": "application/json", "session-id": "random", authorization: "Bearer x" }, body: JSON.stringify({ model: "m", input: [1] }) })
    expect(JSON.parse(await seen[0]!.text())).toEqual({ model: "m", input: [1], prompt_cache_key: "k1" })
    expect(seen[0]!.headers.get("session-id")).toBe("k1")
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer x")
  })

  it("leaves other requests alone", async () => {
    const { seen, base } = capture()
    const keyed = withPromptCacheKey(base, "k1")
    await keyed("https://chatgpt.com/backend-api/codex/models", { method: "GET" })
    await keyed(RESPONSES, { method: "POST", headers: { "content-type": "application/json" }, body: "not json" })
    expect(seen[0]!.method).toBe("GET")
    expect(await seen[1]!.text()).toBe("not json")
  })
})

describe("questionCacheKey", () => {
  it("is the same for the same picture and model, and differs otherwise", async () => {
    const a = new Uint8Array([1, 2, 3])
    expect(await questionCacheKey("m", a)).toBe(await questionCacheKey("m", new Uint8Array([1, 2, 3])))
    expect(await questionCacheKey("m", a)).not.toBe(await questionCacheKey("m", new Uint8Array([1, 2, 4])))
    expect(await questionCacheKey("m", a)).not.toBe(await questionCacheKey("n", a))
  })
})
