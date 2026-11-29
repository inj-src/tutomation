/**
 * A small local server, started and stopped with the WXT dev server, that
 * writes each graded script the dev build sends to the repo's `runs/` folder,
 * in the capture format the solver prototype reads:
 *
 *   runs/<time>-exam-<exam>-script-<id>/
 *     metadata.json, reference.png, student-script-original-N.jpg,
 *     extension/solution.json, extension/annotated-N.jpg
 *
 * `runs/` is gitignored: it holds real student scripts. The server listens on
 * 127.0.0.1 only, and every name it writes is checked first.
 */
import { existsSync } from "node:fs"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { serve, type ServerType } from "@hono/node-server"
import { Hono } from "hono"

import { RUNS_PORT } from "./runs-url"

/** What the extension sends with the files, as the `run` form field. */
interface RunInfo {
  id: string
  entry: string
  flow: string
  maxMarks: number
  savedAt: string
}

const SAFE_ID = /^[\w-]{1,64}$/
const SAFE_NAME = /^[\w-]{1,64}\.[a-z0-9]{1,5}$/i
const extension = (name: string) => name.slice(name.lastIndexOf(".")).toLowerCase()
const files = (value: unknown) => (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter((f): f is File => f instanceof File)

/** The folder a run is written to; a re-solve of the same script replaces its earlier folder. */
async function folderFor(dir: string, run: RunInfo, exam: string) {
  const suffix = `-exam-${exam}-script-${run.id}`
  const earlier = existsSync(dir) ? (await readdir(dir)).find((name) => name.endsWith(suffix)) : undefined
  if (earlier) return join(dir, earlier)
  const time = run.savedAt.slice(0, 19).replace("T", "_").replaceAll(":", "-")
  return join(dir, `${time}${suffix}`)
}

/** The app alone, so tests can call it without a port. `dir` is the `runs/` folder. */
export function createRunsApp(dir: string) {
  const app = new Hono()

  app.get("/health", (c) => c.json({ ok: true, dir }))

  app.post("/runs", async (c) => {
    const body = await c.req.parseBody({ all: true })
    let run: RunInfo
    try {
      run = JSON.parse(String(body.run)) as RunInfo
    } catch {
      return c.json({ error: "The `run` field is not JSON." }, 400)
    }
    const exam = String(run.entry ?? "").split("~")[0] ?? ""
    if (!SAFE_ID.test(String(run.id)) || !SAFE_ID.test(exam) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(String(run.savedAt))) {
      return c.json({ error: "Bad run id, question key or time." }, 400)
    }
    const [reference] = files(body.reference)
    const pages = files(body.page)
    const outputs = files(body.output)
    const named = [reference, ...pages, ...outputs]
    if (!reference || !pages.length) return c.json({ error: "A run needs its reference and at least one page." }, 400)
    if (named.some((f) => !f || !SAFE_NAME.test(f.name))) return c.json({ error: "Bad file name." }, 400)

    const folder = await folderFor(dir, run, exam)
    // A re-solve replaces the extension's outputs; the question and pages are the same.
    await rm(join(folder, "extension"), { recursive: true, force: true })
    await mkdir(join(folder, "extension"), { recursive: true })
    const write = async (name: string, file: File) => writeFile(join(folder, name), new Uint8Array(await file.arrayBuffer()))
    await write(`reference${extension(reference.name)}`, reference)
    await Promise.all(pages.map((page, i) => write(`student-script-original-${i + 1}${extension(page.name)}`, page)))
    await Promise.all(outputs.map((output) => write(`extension/${output.name}`, output)))

    const solution = outputs.find((o) => o.name === "solution.json")
    const score = solution ? ((JSON.parse(await solution.text()) as { result?: { marks?: number } }).result?.marks ?? null) : null
    const metadata = { source: "extension", flow: run.flow, evaluationKey: run.entry, maxScore: run.maxMarks, score, savedAt: run.savedAt }
    await writeFile(join(folder, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`)
    return c.json({ folder })
  })

  return app
}

/** Starts the server; resolves to a function that stops it. */
export function startRunsServer(dir: string, log: (message: string) => void = console.log) {
  return new Promise<() => Promise<void>>((resolve, reject) => {
    const server: ServerType = serve({ fetch: createRunsApp(dir).fetch, hostname: "127.0.0.1", port: RUNS_PORT }, () => {
      log(`Runs server: graded scripts are written to ${dir} (http://127.0.0.1:${RUNS_PORT})`)
      resolve(() => new Promise<void>((done) => server.close(() => done())))
    })
    server.once("error", reject)
  })
}
