import { describe, expect, it } from "vitest"

import { createTraceRecorder, parseReply, sha256Hex, stripImages, type TraceImage } from "./trace"

const PNG = "iVBORw0KGgo="

describe("trace", () => {
  it("replaces image data URLs with their hash, once per image", async () => {
    const seen = new Map<string, TraceImage>()
    const url = `data:image/png;base64,${PNG}`
    const out = (await stripImages({ input: [{ type: "input_image", image_url: url }, { image_url: url }], text: "hi" }, seen)) as { input: { image_url: string }[]; text: string }
    const hash = await sha256Hex(Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)))
    expect(out.input.map((i) => i.image_url)).toEqual([`sha256:${hash}`, `sha256:${hash}`])
    expect(out.text).toBe("hi")
    expect([...seen.values()].map((i) => i.mime)).toEqual(["image/png"])
  })

  it("keeps the completed response of a stream, else the text", () => {
    const stream = 'data: {"type":"response.created"}\n\ndata: {"type":"response.completed","response":{"id":"r1","output":[]}}\n\n'
    expect(parseReply(stream)).toEqual({ id: "r1", output: [] })
    expect(parseReply("not json")).toEqual({ raw: "not json", truncated: false })
  })

  it("records requests, replies and tool calls", async () => {
    const recorder = createTraceRecorder()
    const fetch = recorder.fetch(async () => new Response('data: {"type":"response.completed","response":{"id":"r2"}}\n'))
    await (await fetch("https://example.test/responses", { method: "POST", body: JSON.stringify({ input: [{ image_url: `data:image/png;base64,${PNG}` }] }) })).text()
    recorder.onEvent({ type: "text_delta", delta: "Look" })
    recorder.onEvent({ type: "text_delta", delta: "ing" })
    recorder.onEvent({ type: "tool_start", id: "t1", name: "annotate", input: { page: 1 } })
    recorder.onEvent({ type: "tool_end", id: "t1", name: "annotate", content: "ok", isError: false })
    const trace = await recorder.finish()
    expect(trace.exchanges[0]!.response).toEqual({ id: "r2" })
    expect(JSON.stringify(trace.exchanges[0]!.request)).toContain("sha256:")
    expect(trace.images).toHaveLength(1)
    expect(trace.steps.map((s) => [s.kind, s.name ?? s.output])).toEqual([["text", "Looking"], ["tool", "annotate"]])
    expect(trace.steps[1]!.output).toBe("ok")
  })

  it("keeps a reply's headers, the plan's usage headers among them, but never its cookies", async () => {
    const recorder = createTraceRecorder()
    const headers = { "x-codex-primary-used-percent": "42", "x-ratelimit-remaining-tokens": "900", "set-cookie": "session=secret", "content-type": "text/event-stream" }
    const fetch = recorder.fetch(async () => new Response('data: {"type":"response.completed","response":{"id":"r4"}}\n', { headers }))
    await (await fetch("https://example.test/responses", { method: "POST", body: "{}" })).text()
    const [exchange] = (await recorder.finish()).exchanges
    expect(exchange!.headers).toEqual({ "x-codex-primary-used-percent": "42", "x-ratelimit-remaining-tokens": "900", "content-type": "text/event-stream" })
  })

  it("records a byte request body, and a reply the agent cut off midway, as libfx does", async () => {
    const recorder = createTraceRecorder()
    const events = [
      { type: "response.created", response: { id: "r3", model: "m" } },
      { type: "response.output_item.done", output_index: 1, item: { type: "function_call", name: "finish" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning" } },
    ]
    const encoder = new TextEncoder()
    const fetch = recorder.fetch(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const e of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`))
              // The stream stays open: the agent stops reading and aborts.
            },
          }),
        ),
    )
    const response = await fetch("https://example.test/responses", { method: "POST", body: encoder.encode(JSON.stringify({ model: "m", input: [] })) })
    const reader = response.body!.getReader()
    for (let i = 0; i < events.length; i++) await reader.read()
    await reader.cancel(new DOMException("This operation was aborted", "AbortError"))
    const trace = await recorder.finish()
    expect(trace.exchanges[0]!.request).toEqual({ model: "m", input: [] })
    expect(trace.exchanges[0]!.response).toEqual({ cancelled: true, reply: { id: "r3", model: "m", output: [{ type: "reasoning" }, { type: "function_call", name: "finish" }], cut: true } })
  })

  it("keeps what was read of a reply nobody finished reading", async () => {
    const recorder = createTraceRecorder()
    const fetch = recorder.fetch(async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"partial"')) })))
    const reader = (await fetch("https://example.test/models")).body!.getReader()
    await reader.read()
    const trace = await recorder.finish()
    expect(trace.exchanges[0]!.response).toEqual({ unfinished: true, reply: { raw: '{"partial"', truncated: false } })
  }, 10_000)

  it("records a request handed over as a Request, as the cache key wrapper does", async () => {
    const recorder = createTraceRecorder()
    const fetch = recorder.fetch(async () => new Response("{}"))
    await (await fetch(new Request("https://example.test/responses", { method: "POST", body: JSON.stringify({ prompt_cache_key: "k" }) }))).text()
    expect((await recorder.finish()).exchanges[0]!.request).toEqual({ prompt_cache_key: "k" })
  })
})
