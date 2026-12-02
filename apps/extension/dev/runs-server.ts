/**
 * A small local server, started and stopped with the WXT dev server, that
 * writes each graded script the dev build sends to the repo's `runs/` folder,
 * in the capture format the solver prototype reads:
 *
 *   runs/<time>-exam-<exam>-script-<id>/
 *     metadata.json, reference.png, student-script-original-N.jpg,
 *     extension/solution.json, extension/annotated-N.jpg
 *
 * It is also the driver link: the dev side panel logs what the driver runs and
 * says to `runs/driver-log.jsonl`, and picks up nudges (a line typed into the
 * terminal, as the teacher would) that a local watcher posts while a batch runs.
 *
 * Each run and each decision log line also go to the training dataset, the
 * local Postgres database of @repo/dataset, with every attempt kept: a re-solve
 * moves the earlier extension/ folder aside instead of replacing it.
 *
 * `runs/` is gitignored: it holds real student scripts. The server listens on
 * 127.0.0.1 only, and every name it writes is checked first. Web pages cannot
 * use the driver link: requests with a web origin or a foreign host are
 * refused, and a nudge needs a custom header, which a page cannot send here
 * without a CORS preflight this server never answers.
 */
import { existsSync } from "node:fs"
import { appendFile, mkdir, readdir, rename, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { serve, type ServerType } from "@hono/node-server"
import {
  gitState,
  openDataset,
  saveAttempt,
  saveDecisions,
  saveDriverCalls,
  saveDriverEvents,
  type AttemptCapture,
  type DecisionEntry,
  type DriverCallEntry,
  type DriverImage,
  type Trace,
} from "@repo/dataset"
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

/** Where runs and decisions are saved for training; absent when the database is not reachable. */
export interface DatasetStore {
  saveAttempt(capture: AttemptCapture): Promise<number | null>
  saveDecisions(entries: DecisionEntry[]): Promise<number>
  saveDriverCalls(entries: DriverCallEntry[], images?: DriverImage[]): Promise<number>
  saveDriverEvents(events: { at: string; kind: string; text: string }[]): Promise<number>
}

/** Saves to the dataset without failing the request: the dataset is a copy, never in the way. */
async function quietly(what: string, save: () => Promise<unknown>) {
  try {
    await save()
  } catch (error) {
    console.warn(`Runs server: ${what} not saved to the dataset: ${error instanceof Error ? error.message : error}`)
  }
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }
const imageOf = async (file: File) => ({ mime: MIME[extension(file.name)] ?? "application/octet-stream", bytes: new Uint8Array(await file.arrayBuffer()) })

/** The run as one dataset attempt: its question, pages, grade, annotated pages and trace. */
async function captureOf(run: RunInfo, reference: File, pages: File[], outputs: File[], folder: string, repo: string): Promise<AttemptCapture | null> {
  const solutionFile = outputs.find((o) => o.name === "solution.json")
  if (!solutionFile) return null
  const solution = JSON.parse(await solutionFile.text()) as Record<string, any>
  const traceFile = outputs.find((o) => o.name === "trace.json")
  let trace: Trace | null = null
  if (traceFile) {
    const saved = JSON.parse(await traceFile.text()) as Omit<Trace, "images"> & { images: { sha256: string; mime: string; file: string }[] }
    const images = await Promise.all(
      saved.images.map(async (image) => {
        const file = outputs.find((o) => o.name === image.file)
        return file ? { sha256: image.sha256, mime: image.mime, bytes: new Uint8Array(await file.arrayBuffer()) } : null
      }),
    )
    trace = { exchanges: saved.exchanges, steps: saved.steps, images: images.filter((i) => i !== null) }
  }
  const questionFile = outputs.find((o) => o.name === "question.json")
  const text = questionFile ? (JSON.parse(await questionFile.text()) as { markdown?: string; questionHtml?: string; answerHtml?: string | null; styles?: string; fonts?: string[]; untyped?: number; figures?: number }) : null
  const annotated = outputs.filter((o) => /^annotated-\d+\./.test(o.name)).sort((a, b) => parseInt(a.name.slice(10)) - parseInt(b.name.slice(10)))
  return {
    question: {
      key: run.entry,
      flow: run.flow,
      maxMarks: run.maxMarks,
      reference: await imageOf(reference),
      questionMd: text?.markdown ?? null,
      html: text?.questionHtml ? { questionHtml: text.questionHtml, answerHtml: text.answerHtml ?? null, styles: text.styles ?? "", meta: { fonts: text.fonts, untyped: text.untyped, figures: text.figures } } : null,
    },
    script: { portalId: run.id, pages: await Promise.all(pages.map(imageOf)), folder: folder.slice(folder.lastIndexOf("/") + 1) },
    attempt: {
      source: "extension",
      model: solution.model ?? solution.metrics?.model ?? null,
      solvedAt: solution.solvedAt ?? run.savedAt,
      note: solution.note ?? null,
      referenceMode: "image",
      result: solution.result ?? null,
      error: solution.error ?? null,
      pages: solution.pages,
      metrics: solution.metrics,
      usage: solution.usage,
      seconds: solution.seconds ?? null,
      git: gitState(repo),
      raw: solution,
      annotated: await Promise.all(annotated.map(imageOf)),
    },
    trace,
  }
}

/** The folder a run is written to; a re-solve of the same script replaces its earlier folder. */
async function folderFor(dir: string, run: RunInfo, exam: string) {
  const suffix = `-exam-${exam}-script-${run.id}`
  const earlier = existsSync(dir) ? (await readdir(dir)).find((name) => name.endsWith(suffix)) : undefined
  if (earlier) return join(dir, earlier)
  const time = run.savedAt.slice(0, 19).replace("T", "_").replaceAll(":", "-")
  return join(dir, `${time}${suffix}`)
}

/** The app alone, so tests can call it without a port. `dir` is the `runs/` folder. */
export function createRunsApp(dir: string, dataset: DatasetStore | null = null) {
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
    // A failed solve goes to the dataset only: the folder keeps the last real grade.
    if (body.failed === "1") {
      let saved: "saved" | "no database" | "failed" = "no database"
      if (dataset) {
        saved = "failed"
        await quietly(`failed run ${run.id}`, async () => {
          const capture = await captureOf(run, reference, pages, outputs, folder, join(dir, ".."))
          if (capture) await dataset.saveAttempt(capture)
          saved = "saved"
        })
      }
      return c.json({ folder: null, dataset: saved })
    }
    // A re-solve keeps the earlier attempt beside it, as extension-<its time>/; the question and pages are the same.
    const current = join(folder, "extension")
    if (existsSync(current)) await rename(current, join(folder, `extension-${(await stat(current)).mtime.toISOString().replaceAll(":", "-")}`))
    await mkdir(current, { recursive: true })
    const write = async (name: string, file: File) => writeFile(join(folder, name), new Uint8Array(await file.arrayBuffer()))
    await write(`reference${extension(reference.name)}`, reference)
    await Promise.all(pages.map((page, i) => write(`student-script-original-${i + 1}${extension(page.name)}`, page)))
    await Promise.all(outputs.map((output) => write(`extension/${output.name}`, output)))

    const solution = outputs.find((o) => o.name === "solution.json")
    const score = solution ? ((JSON.parse(await solution.text()) as { result?: { marks?: number } }).result?.marks ?? null) : null
    const metadata = { source: "extension", flow: run.flow, evaluationKey: run.entry, maxScore: run.maxMarks, score, savedAt: run.savedAt }
    await writeFile(join(folder, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`)

    let saved: "saved" | "already saved" | "no database" | "failed" = "no database"
    if (dataset) {
      try {
        const capture = await captureOf(run, reference, pages, outputs, folder, join(dir, ".."))
        saved = capture && (await dataset.saveAttempt(capture)) !== null ? "saved" : "already saved"
      } catch (error) {
        saved = "failed"
        console.warn(`Runs server: run ${run.id} was written to disk but not to the dataset: ${error instanceof Error ? error.message : error}`)
      }
    }
    return c.json({ folder, dataset: saved })
  })

  const nudges: string[] = []
  const fromExtension = async (c: Parameters<Parameters<typeof app.use>[1]>[0], next: () => Promise<void>) => {
    const origin = c.req.header("origin")
    const host = c.req.header("host") ?? ""
    if ((origin && !origin.startsWith("chrome-extension://")) || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return c.json({ error: "Not for web pages." }, 403)
    await next()
  }
  app.use("/driver/*", fromExtension)
  app.use("/decisions", fromExtension)

  app.post("/decisions", async (c) => {
    const entries = (await c.req.json().catch(() => null)) as DecisionEntry[] | null
    if (!Array.isArray(entries)) return c.json({ error: "Want an array of decision log lines." }, 400)
    if (!dataset) return c.json({ saved: 0, dataset: "no database" })
    try {
      return c.json({ saved: await dataset.saveDecisions(entries.slice(0, 10_000)) })
    } catch (error) {
      console.warn(`Runs server: decision log lines were not saved: ${error instanceof Error ? error.message : error}`)
      return c.json({ error: "The dataset refused them." }, 500)
    }
  })
  app.post("/driver/log", async (c) => {
    const entry = (await c.req.json().catch(() => null)) as { at?: unknown; kind?: unknown; text?: unknown } | null
    if (!entry || typeof entry.kind !== "string" || typeof entry.text !== "string") return c.json({ error: "Want { at, kind, text }." }, 400)
    await mkdir(dir, { recursive: true })
    const line = { at: String(entry.at ?? new Date().toISOString()), kind: entry.kind.slice(0, 20), text: entry.text.slice(0, 8000) }
    await appendFile(join(dir, "driver-log.jsonl"), `${JSON.stringify(line)}\n`)
    if (dataset) await quietly("a driver log line", () => dataset.saveDriverEvents([line]))
    return c.json({ ok: true })
  })
  app.post("/driver/nudge", async (c) => {
    if (c.req.header("x-tutomation-nudge") !== "1") return c.json({ error: "Missing the x-tutomation-nudge header." }, 403)
    const text = (await c.req.text()).trim()
    if (!text || text.length > 500 || /[\r\n]/.test(text)) return c.json({ error: "A nudge is one line of up to 500 characters." }, 400)
    nudges.push(text)
    if (dataset) await quietly("a nudge", () => dataset.saveDriverEvents([{ at: new Date().toISOString(), kind: "nudge", text }]))
    return c.json({ queued: nudges.length })
  })
  app.get("/driver/nudge", (c) => c.json(nudges.splice(0)))
  // Each driver model call with its request and reply, and the calls kept before the dataset existed.
  app.post("/driver/calls", async (c) => {
    const body = (await c.req.json().catch(() => null)) as DriverCallEntry[] | { calls?: DriverCallEntry[]; images?: DriverImage[] } | null
    const entries = Array.isArray(body) ? body : body?.calls
    if (!Array.isArray(entries)) return c.json({ error: "Want driver calls." }, 400)
    if (!dataset) return c.json({ saved: 0, dataset: "no database" })
    const images = (!Array.isArray(body) && Array.isArray(body?.images) ? body.images : []).slice(0, 500)
    let saved = 0
    await quietly("driver calls", async () => (saved = await dataset.saveDriverCalls(entries.slice(0, 10_000), images)))
    return c.json({ saved })
  })

  return app
}

/** Starts the server; resolves to a function that stops it. */
export async function startRunsServer(dir: string, log: (message: string) => void = console.log) {
  const opened = await openDataset().catch((error: unknown) => {
    log(`Runs server: the training dataset is not reachable (${error instanceof Error ? error.message : error}); runs go to ${dir} only.`)
    return null
  })
  const dataset: DatasetStore | null = opened && {
    saveAttempt: (capture) => saveAttempt(opened, capture),
    saveDecisions: (entries) => saveDecisions(opened, entries),
    saveDriverCalls: (entries, images) => saveDriverCalls(opened, entries, images),
    saveDriverEvents: (events) => saveDriverEvents(opened, events),
  }
  return new Promise<() => Promise<void>>((resolve, reject) => {
    const server: ServerType = serve({ fetch: createRunsApp(dir, dataset).fetch, hostname: "127.0.0.1", port: RUNS_PORT }, () => {
      log(`Runs server: graded scripts are written to ${dir}${dataset ? " and the training dataset" : ""} (http://127.0.0.1:${RUNS_PORT})`)
      resolve(() => new Promise<void>((done) => server.close(() => void (opened?.close() ?? Promise.resolve()).finally(done))))
    })
    server.once("error", reject)
  })
}
