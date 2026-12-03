import { describe, expect, it } from "vitest"

import { questionCacheKey, REFERENCE_BOUNDARY, withPromptCacheKey, withReferenceFirst } from "./cache-key"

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

it("splits libfx's combined user content after the reusable reference", async () => {
  const inputText = (text: string) => ({ type: "input_text", text })
  const image = (data: string) => ({ type: "input_image", image_url: `data:image/png;base64,${data}` })
  const reference = "Maximum marks for this question: 2.5. Image 1 is the question and sample answer.\n#1 A correction"
  const script = "The script has one page."
  const instructions = { role: "developer", content: [inputText("Grade the script.")] }
  const toolOutput = { type: "function_call_output", output: "Zoomed page." }
  const body = { input: [instructions, { role: "user", content: [inputText(`${reference}\n${REFERENCE_BOUNDARY}\n\n${script}`), image("reference"), image("script")] }, toolOutput], store: false }
  const base: typeof fetch = async (request) => new Response(await (request as Request).text(), { headers: { "session-id": (request as Request).headers.get("session-id") ?? "" } })
  const fetch = withReferenceFirst(withPromptCacheKey(base, "question-key"), true)
  const options = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
  const url = "https://example.invalid/responses"
  const response = await fetch(url, options)
  const sent = await response.json()
  expect(sent).toEqual({
    ...body,
    prompt_cache_key: "question-key",
    input: [instructions, { role: "user", content: [inputText(reference), image("reference")] }, { role: "user", content: [inputText(script), image("script")] }, toolOutput],
  })
  expect(response.headers.get("session-id")).toBe("question-key")
  expect(await (await fetch(url, { ...options, body: JSON.stringify(sent) })).json()).toEqual(sent)
  expect(await (await fetch("https://example.invalid/models", options)).json()).toEqual(body)
})
