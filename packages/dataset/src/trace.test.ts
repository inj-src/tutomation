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
})
