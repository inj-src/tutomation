/**
 * Each solve builds a fresh libfx agent, which first asks npm for the latest
 * Codex version and then ChatGPT for the account's model list: two requests,
 * 1.3 s on average, before the model sees the script. Their answers change
 * rarely, so they are kept for an hour and answered from memory meanwhile.
 * Only these two GETs are kept, only a 200, and the model list per account.
 */
const MEMO_MS = 60 * 60 * 1000
const MEMOIZED = [/^https:\/\/registry\.npmjs\.org\/@openai\/codex\/latest$/, /^https:\/\/chatgpt\.com\/backend-api\/codex\/models(\?|$)/]

interface Kept {
  at: number
  status: number
  statusText: string
  headers: [string, string][]
  body: ArrayBuffer
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** Where the answers are kept: one per side panel, shared by every solve's fetch. */
export type StartupMemo = Map<string, Kept>
export const newStartupMemo = (): StartupMemo => new Map()

/** Wraps a fetch so the two startup lookups are answered from `kept` for an hour. `now` is for tests. */
export function memoizeStartupFetches(inner: Fetch, kept: StartupMemo = newStartupMemo(), now: () => number = Date.now): Fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null
    const url = request?.url ?? String(input)
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
    if (method !== "GET" || !MEMOIZED.some((pattern) => pattern.test(url))) return inner(input, init)
    // The model list belongs to the account, so its key carries who asked; npm's answer is the same for all.
    const headers = new Headers(init?.headers ?? request?.headers)
    const key = MEMOIZED[0]!.test(url) ? url : `${url}\n${headers.get("chatgpt-account-id") ?? ""}\n${headers.get("authorization") ?? ""}`
    const hit = kept.get(key)
    if (hit && now() - hit.at < MEMO_MS) return new Response(hit.body.slice(0), { status: hit.status, statusText: hit.statusText, headers: hit.headers })
    const response = await inner(input, init)
    if (response.status !== 200) return response
    const body = await response.arrayBuffer()
    // The body is already decoded: its old encoding and length would no longer describe it.
    const plain = [...response.headers].filter(([name]) => !/^content-(encoding|length)$/i.test(name))
    kept.set(key, { at: now(), status: response.status, statusText: response.statusText, headers: plain, body })
    return new Response(body.slice(0), { status: response.status, statusText: response.statusText, headers: plain })
  }
}
