import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { AttemptCapture } from "@repo/dataset"

import { createRunsApp, type DatasetStore } from "./runs-server"

let dir: string
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "runs-"))))
afterEach(() => rm(dir, { recursive: true, force: true }))

const send = (app: ReturnType<typeof createRunsApp>, run: object, extra: (form: FormData) => void = () => {}) => {
  const form = new FormData()
  form.append("run", JSON.stringify(run))
  form.append("reference", new File([new Uint8Array([1])], "reference.png"))
  form.append("page", new File([new Uint8Array([2])], "page-1.jpg"))
  form.append("page", new File([new Uint8Array([3])], "page-2.jpg"))
  form.append("output", new File([JSON.stringify({ result: { marks: 1.5 } })], "solution.json"))
  extra(form)
  return app.request("/runs", { method: "POST", body: form })
}
/** A dataset that keeps what it is given, for the tests. */
function fakeDataset() {
  const kept = { attempts: [] as AttemptCapture[], decisions: [] as unknown[], calls: [] as unknown[], events: [] as { kind: string; text: string }[] }
  const store: DatasetStore = {
    saveAttempt: async (c) => (kept.attempts.push(c), kept.attempts.length),
    saveDecisions: async (e) => (kept.decisions.push(...e), e.length),
    saveDriverCalls: async (e) => (kept.calls.push(...e), e.length),
    saveDriverEvents: async (e) => (kept.events.push(...e), e.length),
  }
  return { store, kept }
}
const run = { id: "40100001", entry: "4010~101~1~2~4~1", flow: "saq", maxMarks: 2.5, savedAt: "2026-11-29T07:39:00.109Z" }

describe("runs server", () => {
  it("writes a run in the capture format the solver prototype reads", async () => {
    const response = await send(createRunsApp(dir), run)
    expect(response.status).toBe(200)
    const [folder] = await readdir(dir)
    expect(folder).toBe("2026-11-29_07-39-00-exam-4010-script-40100001")
    expect((await readdir(join(dir, folder!))).sort()).toEqual(["extension", "metadata.json", "reference.png", "student-script-original-1.jpg", "student-script-original-2.jpg"])
    const metadata = JSON.parse(await readFile(join(dir, folder!, "metadata.json"), "utf8"))
    expect(metadata).toMatchObject({ source: "extension", flow: "saq", evaluationKey: run.entry, maxScore: 2.5, score: 1.5 })
  })

  it("keeps the earlier attempt beside a re-solve, in the same script's folder", async () => {
    const app = createRunsApp(dir)
    await send(app, run, (form) => form.append("output", new File([new Uint8Array([4])], "annotated-1.jpg")))
    await send(app, { ...run, savedAt: "2026-11-29T08:00:00.000Z" })
    const folders = await readdir(dir)
    expect(folders).toHaveLength(1)
    const inside = (await readdir(join(dir, folders[0]!))).filter((n) => n.startsWith("extension")).sort()
    expect(inside).toHaveLength(2)
    expect(await readdir(join(dir, folders[0]!, "extension"))).toEqual(["solution.json"])
    expect((await readdir(join(dir, folders[0]!, inside[1]!))).sort()).toEqual(["annotated-1.jpg", "solution.json"])
  })

  it("saves the run and its trace to the dataset", async () => {
    const { store, kept } = fakeDataset()
    const saved = kept.attempts
    const app = createRunsApp(dir, store)
    const trace = { exchanges: [{ seq: 0, atMs: 0, ms: 5, status: 200, url: "u", request: { input: ["sha256:ab"] }, response: { id: "r" } }], steps: [], images: [{ sha256: "ab", mime: "image/png", file: "trace-img-1.png" }] }
    const response = await send(app, run, (form) => {
      form.append("output", new File([new Uint8Array([4])], "annotated-1.jpg"))
      form.append("output", new File([JSON.stringify(trace)], "trace.json"))
      form.append("output", new File([new Uint8Array([9])], "trace-img-1.png"))
      form.append("output", new File([JSON.stringify({ markdown: "## Question", questionHtml: "<div>q</div>", answerHtml: null, styles: "", fonts: ["SutonnyMJ"], untyped: 0, figures: 0 })], "question.json"))
    })
    expect(await response.json()).toMatchObject({ dataset: "saved" })
    const [capture] = saved
    expect(capture!.question).toMatchObject({ key: run.entry, maxMarks: 2.5, reference: { mime: "image/png" } })
    expect(capture!.script.pages.map((p) => [...p.bytes])).toEqual([[2], [3]])
    expect(capture!.attempt).toMatchObject({ source: "extension", result: { marks: 1.5 }, annotated: [{ mime: "image/jpeg" }] })
    expect(capture!.trace!.images.map((i) => [i.sha256, [...i.bytes]])).toEqual([["ab", [9]]])
    expect(capture!.question).toMatchObject({ questionMd: "## Question", html: { questionHtml: "<div>q</div>", meta: { fonts: ["SutonnyMJ"] } } })
  })

  it("saves a failed solve to the dataset only, leaving the folder alone", async () => {
    const { store, kept } = fakeDataset()
    const app = createRunsApp(dir, store)
    const response = await send(app, run, (form) => {
      form.append("failed", "1")
      form.set("output", new File([JSON.stringify({ result: null, failed: true, error: "The model stopped", solvedAt: run.savedAt })], "solution.json"))
    })
    expect(await response.json()).toEqual({ folder: null, dataset: "saved" })
    expect(await readdir(dir)).toEqual([])
    expect(kept.attempts[0]!.attempt).toMatchObject({ result: null, error: "The model stopped" })
  })

  it("saves the driver's log lines, nudges and calls", async () => {
    const { store, kept } = fakeDataset()
    const app = createRunsApp(dir, store)
    const headers = { host: "127.0.0.1:8732", "content-type": "application/json" }
    await app.request("/driver/log", { method: "POST", headers, body: JSON.stringify({ kind: "reply", text: "Submitted." }) })
    await app.request("/driver/nudge", { method: "POST", headers: { ...headers, "x-tutomation-nudge": "1" }, body: "continue" })
    expect(await (await app.request("/driver/calls", { method: "POST", headers, body: JSON.stringify([{ at: run.savedAt, model: "m" }]) })).json()).toEqual({ saved: 1 })
    expect(kept.events.map((e) => [e.kind, e.text])).toEqual([["reply", "Submitted."], ["nudge", "continue"]])
    expect(kept.calls).toHaveLength(1)
  })

  it("saves decision log lines sent by the extension only", async () => {
    const app = createRunsApp(dir, fakeDataset().store)
    const post = (headers: Record<string, string>) => app.request("/decisions", { method: "POST", headers: { host: "127.0.0.1:8732", "content-type": "application/json", ...headers }, body: JSON.stringify([{ at: run.savedAt }]) })
    expect(await (await post({ origin: "chrome-extension://abc" })).json()).toEqual({ saved: 1 })
    expect((await post({ origin: "https://example.com" })).status).toBe(403)
  })

  it("refuses names that could leave the runs folder", async () => {
    const app = createRunsApp(dir)
    expect((await send(app, { ...run, id: "../x" })).status).toBe(400)
    expect((await send(app, run, (form) => form.append("output", new File([new Uint8Array([1])], "../evil.jpg")))).status).toBe(400)
    expect(await readdir(dir)).toEqual([])
  })

  it("logs the driver and hands nudges to the side panel once", async () => {
    const app = createRunsApp(dir)
    const host = { host: "127.0.0.1:8732" }
    expect((await app.request("/driver/log", { method: "POST", headers: { ...host, "content-type": "application/json" }, body: JSON.stringify({ kind: "reply", text: "Submitted." }) })).status).toBe(200)
    expect(JSON.parse(await readFile(join(dir, "driver-log.jsonl"), "utf8"))).toMatchObject({ kind: "reply", text: "Submitted." })
    expect((await app.request("/driver/nudge", { method: "POST", headers: { ...host, "x-tutomation-nudge": "1" }, body: "continue" })).status).toBe(200)
    expect(await (await app.request("/driver/nudge", { headers: { ...host, origin: "chrome-extension://abc" } })).json()).toEqual(["continue"])
    expect(await (await app.request("/driver/nudge", { headers: host })).json()).toEqual([])
  })

  it("refuses web pages and malformed nudges", async () => {
    const app = createRunsApp(dir)
    const host = { host: "127.0.0.1:8732" }
    const nudge = (headers: Record<string, string>, body = "continue") => app.request("/driver/nudge", { method: "POST", headers: { ...host, "x-tutomation-nudge": "1", ...headers }, body })
    expect((await nudge({ origin: "https://example.com" })).status).toBe(403)
    expect((await nudge({ host: "evil.example:8732" })).status).toBe(403)
    expect((await app.request("/driver/nudge", { method: "POST", headers: host, body: "continue" })).status).toBe(403)
    expect((await nudge({}, "two\nlines")).status).toBe(400)
    expect(await (await app.request("/driver/nudge", { headers: host })).json()).toEqual([])
  })
})
