import { describe, expect, it } from "vitest"

import { memoizeStartupFetches, newStartupMemo } from "./fetch-memo"

const NPM = "https://registry.npmjs.org/@openai/codex/latest"
const MODELS = "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0"
const RESPONSES = "https://chatgpt.com/backend-api/codex/responses"

/** A fetch that counts its calls and answers each with its number. */
function counting(status = 200) {
  const calls: string[] = []
  const fetch = async (input: RequestInfo | URL) => {
    calls.push(input instanceof Request ? input.url : String(input))
    return new Response(JSON.stringify({ n: calls.length }), { status, headers: { "content-type": "application/json" } })
  }
  return { calls, fetch }
}

describe("memoizeStartupFetches", () => {
  it("answers the two startup lookups from memory for an hour", async () => {
    let now = 0
    const { calls, fetch } = counting()
    const memo = memoizeStartupFetches(fetch, undefined, () => now)
    for (const url of [NPM, MODELS, NPM, MODELS]) await memo(url, { headers: { "chatgpt-account-id": "a" } })
    expect(calls).toEqual([NPM, MODELS])
    expect(await (await memo(NPM)).json()).toEqual({ n: 1 })
    now = 60 * 60 * 1000
    expect(await (await memo(NPM)).json()).toEqual({ n: 3 })
  })

  it("keeps the model list per account", async () => {
    const { calls, fetch } = counting()
    const memo = memoizeStartupFetches(fetch)
    await memo(MODELS, { headers: { "chatgpt-account-id": "a" } })
    await memo(new Request(MODELS, { headers: { "chatgpt-account-id": "b" } }))
    await memo(MODELS, { headers: { "chatgpt-account-id": "a" } })
    expect(calls).toHaveLength(2)
  })

  it("never keeps a failed answer, a POST or any other request", async () => {
    const failing = counting(500)
    const memo = memoizeStartupFetches(failing.fetch)
    await memo(NPM)
    await memo(NPM)
    expect(failing.calls).toHaveLength(2)
    const { calls, fetch } = counting()
    const other = memoizeStartupFetches(fetch)
    await other(RESPONSES, { method: "POST", body: "{}" })
    await other(RESPONSES, { method: "POST", body: "{}" })
    await other(MODELS, { method: "POST" })
    await other(MODELS, { method: "POST" })
    expect(calls).toHaveLength(4)
  })

  it("shares what it keeps between the wrappers of one store, as each solve makes its own", async () => {
    const store = newStartupMemo()
    const first = counting()
    await memoizeStartupFetches(first.fetch, store)(NPM)
    const second = counting()
    expect(await (await memoizeStartupFetches(second.fetch, store)(NPM)).json()).toEqual({ n: 1 })
    expect(second.calls).toHaveLength(0)
  })
})
