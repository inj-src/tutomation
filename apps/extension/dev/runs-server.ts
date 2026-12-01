/**
 * A small local server, started and stopped with the WXT dev server, that
 * writes each graded script the dev build sends to the repo's `runs/` folder,
 * in the capture format the solver prototype reads:
 *
 *   runs/<time>-exam-<exam>-script-<id>/
 *     metadata.json, reference.png, reference-figure-N.png (the sample answer's own images),
 *     student-script-original-N.jpg,
 *     extension/solution.json, extension/annotated-N.jpg
 *
 * It is also the driver link: the dev side panel logs what the driver runs and
 * says to `runs/driver-log.jsonl`, and picks up nudges (a line typed into the
 * terminal, as the teacher would) that a local watcher posts while a batch runs.
 *
 * `runs/` is gitignored: it holds real student scripts. The server listens on
 * 127.0.0.1 only, and every name it writes is checked first. Web pages cannot
 * use the driver link: requests with a web origin or a foreign host are
 * refused, and a nudge needs a custom header, which a page cannot send here
 * without a CORS preflight this server never answers.
 */
import { existsSync } from "node:fs"
import { appendFile, mkdir, readdir, rm, writeFile } from "node:fs/promises"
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
  /** Where each figure file sits on the reference, in its pixels, and where it came from. */
  figures?: { rect: { x: number; y: number; width: number; height: number }; src: string; source: string }[]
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
    const figures = files(body.figure)
    const named = [reference, ...pages, ...outputs, ...figures]
    if (!reference || !pages.length) return c.json({ error: "A run needs its reference and at least one page." }, 400)
    if (named.some((f) => !f || !SAFE_NAME.test(f.name))) return c.json({ error: "Bad file name." }, 400)

    const folder = await folderFor(dir, run, exam)
    // A re-solve replaces the extension's outputs; the question and pages are the same.
    await rm(join(folder, "extension"), { recursive: true, force: true })
    await mkdir(join(folder, "extension"), { recursive: true })
    const write = async (name: string, file: File) => writeFile(join(folder, name), new Uint8Array(await file.arrayBuffer()))
    await write(`reference${extension(reference.name)}`, reference)
    await Promise.all(pages.map((page, i) => write(`student-script-original-${i + 1}${extension(page.name)}`, page)))
    const figureFiles = await Promise.all(
      figures.map(async (figure, i) => {
        const name = `reference-figure-${i + 1}${extension(figure.name)}`
        await write(name, figure)
        return { file: name, ...run.figures?.[i] }
      }),
    )
    await Promise.all(outputs.map((output) => write(`extension/${output.name}`, output)))

    const solution = outputs.find((o) => o.name === "solution.json")
    const score = solution ? ((JSON.parse(await solution.text()) as { result?: { marks?: number } }).result?.marks ?? null) : null
    const metadata = { source: "extension", flow: run.flow, evaluationKey: run.entry, maxScore: run.maxMarks, score, savedAt: run.savedAt, ...(figureFiles.length ? { figures: figureFiles } : {}) }
    await writeFile(join(folder, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`)
    return c.json({ folder })
  })

  const nudges: string[] = []
  app.use("/driver/*", async (c, next) => {
    const origin = c.req.header("origin")
    const host = c.req.header("host") ?? ""
    if ((origin && !origin.startsWith("chrome-extension://")) || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return c.json({ error: "Not for web pages." }, 403)
    await next()
  })
  app.post("/driver/log", async (c) => {
    const entry = (await c.req.json().catch(() => null)) as { at?: unknown; kind?: unknown; text?: unknown } | null
    if (!entry || typeof entry.kind !== "string" || typeof entry.text !== "string") return c.json({ error: "Want { at, kind, text }." }, 400)
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, "driver-log.jsonl"), `${JSON.stringify({ at: String(entry.at ?? new Date().toISOString()), kind: entry.kind.slice(0, 20), text: entry.text.slice(0, 8000) })}\n`)
    return c.json({ ok: true })
  })
  app.post("/driver/nudge", async (c) => {
    if (c.req.header("x-tutomation-nudge") !== "1") return c.json({ error: "Missing the x-tutomation-nudge header." }, 403)
    const text = (await c.req.text()).trim()
    if (!text || text.length > 500 || /[\r\n]/.test(text)) return c.json({ error: "A nudge is one line of up to 500 characters." }, 400)
    nudges.push(text)
    return c.json({ queued: nudges.length })
  })
  app.get("/driver/nudge", (c) => c.json(nudges.splice(0)))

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
