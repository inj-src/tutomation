import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createRunsApp } from "./runs-server"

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

  it("replaces the same script's folder after a re-solve", async () => {
    const app = createRunsApp(dir)
    await send(app, run, (form) => form.append("output", new File([new Uint8Array([4])], "annotated-1.jpg")))
    await send(app, { ...run, savedAt: "2026-11-29T08:00:00.000Z" })
    const folders = await readdir(dir)
    expect(folders).toHaveLength(1)
    expect(await readdir(join(dir, folders[0]!, "extension"))).toEqual(["solution.json"])
  })

  it("refuses names that could leave the runs folder", async () => {
    const app = createRunsApp(dir)
    expect((await send(app, { ...run, id: "../x" })).status).toBe(400)
    expect((await send(app, run, (form) => form.append("output", new File([new Uint8Array([1])], "../evil.jpg")))).status).toBe(400)
    expect(await readdir(dir)).toEqual([])
  })
})
