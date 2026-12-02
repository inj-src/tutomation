/**
 * Imports the repo's `runs/` folders into the dataset: each question, script and
 * page, the extension's grade (extension/solution.json, its trace when saved),
 * every prototype variant (v3/<variant>/result.json and transcript.md), and the
 * older captures' own metadata. Safe to run again: saved attempts are skipped.
 *
 *   pnpm --filter @repo/dataset backfill [--runs <dir>] [--reference-dir <dir of U<set>-Q<serial>-v<version>.md> --reference-exam <examId>]
 *
 * The Markdown files are named without their exam, so they are attached only to
 * that exam's questions: another exam's U1-Q10 is a different question.
 */
import { existsSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { openDataset } from "../src/db"
import { saveAttempt, type AttemptCapture, type ImageFile } from "../src/save"
import type { Trace } from "../src/trace"

const REPO = resolve(import.meta.dirname, "../../..")
const { values: args } = parseArgs({ options: { runs: { type: "string", default: join(REPO, "runs") }, "reference-dir": { type: "string" }, "reference-exam": { type: "string" } } })
if (args["reference-dir"] && !args["reference-exam"]) throw new Error("--reference-dir needs --reference-exam: the exam its questions are from.")

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" }
const mimeOf = (name: string) => MIME[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"
const image = async (path: string): Promise<ImageFile> => ({ mime: mimeOf(path), bytes: new Uint8Array(await readFile(path)) })
const json = async (path: string) => JSON.parse(await readFile(path, "utf8")) as Record<string, any>
const numbered = (names: string[], prefix: string) =>
  names
    .filter((n) => n.startsWith(prefix) && /^\d+\./.test(n.slice(prefix.length)))
    .sort((a, b) => parseInt(a.slice(prefix.length)) - parseInt(b.slice(prefix.length)))

/** The question as Markdown, when a converted file for it exists. */
async function questionMd(key: string) {
  const [exam, , , set, serial, version] = key.split("~")
  if (!args["reference-dir"] || exam !== args["reference-exam"]) return null
  const path = join(args["reference-dir"], `U${set}-Q${serial}-v${version}.md`)
  return existsSync(path) ? readFile(path, "utf8") : null
}

/** A trace saved next to solution.json (trace.json plus the images it names). */
async function traceIn(dir: string): Promise<Trace | null> {
  if (!existsSync(join(dir, "trace.json"))) return null
  const saved = (await json(join(dir, "trace.json"))) as Omit<Trace, "images"> & { images: { sha256: string; mime: string; file: string }[] }
  const images = await Promise.all(saved.images.map(async (i) => ({ sha256: i.sha256, mime: i.mime, bytes: new Uint8Array(await readFile(join(dir, i.file))) })))
  return { exchanges: saved.exchanges, steps: saved.steps, images }
}

const dataset = await openDataset()
const counts = { folders: 0, skipped: 0, saved: 0, again: 0, failed: 0 }

for (const folder of (await readdir(args.runs)).sort()) {
  const dir = join(args.runs, folder)
  if (!existsSync(join(dir, "metadata.json"))) continue
  const metadata = await json(join(dir, "metadata.json"))
  const names = await readdir(dir)
  const reference = names.find((n) => n.startsWith("reference."))
  const pages = numbered(names, "student-script-original-")
  const portalId = /-script-([\w-]+)$/.exec(folder)?.[1]
  if (!metadata.evaluationKey || !reference || !pages.length || !portalId) {
    counts.skipped++
    continue
  }
  counts.folders++
  const base = {
    question: { key: String(metadata.evaluationKey), flow: metadata.flow ?? null, maxMarks: metadata.maxScore ?? null, reference: await image(join(dir, reference)), questionMd: await questionMd(String(metadata.evaluationKey)) },
    script: { portalId, pages: await Promise.all(pages.map((p) => image(join(dir, p)))), folder },
  }
  const captures: AttemptCapture[] = []

  // extension/ is the latest grade; extension-<time>/ are earlier attempts a re-solve kept.
  const graded = names.filter((n) => /^extension(-.+)?$/.test(n) && existsSync(join(dir, n, "solution.json")))
  for (const name of graded) {
    const extension = join(dir, name)
    const solution = await json(join(extension, "solution.json"))
    const ext = await readdir(extension)
    captures.push({
      ...base,
      attempt: {
        source: "extension",
        model: solution.model ?? solution.metrics?.model ?? null,
        solvedAt: solution.solvedAt ?? metadata.savedAt ?? (await stat(join(extension, "solution.json"))).mtime.toISOString(),
        note: solution.note ?? null,
        referenceMode: "image",
        result: solution.result ?? null,
        pages: solution.pages,
        metrics: solution.metrics,
        usage: solution.usage,
        seconds: solution.seconds ?? null,
        raw: solution,
        annotated: await Promise.all(numbered(ext, "annotated-").map((n) => image(join(extension, n)))),
      },
      trace: await traceIn(extension),
    })
  }
  if (!graded.length) {
    // Older captures: what the portal or the earlier tool recorded, kept as it was.
    const evaluated = numbered(names, "student-script-evaluated-")
    captures.push({
      ...base,
      attempt: {
        source: metadata.source === "extension" ? "extension" : "prototype",
        variant: metadata.source === "extension" ? "" : `metadata:${metadata.source ?? "unknown"}`,
        model: null,
        solvedAt: metadata.savedAt ?? (await stat(join(dir, "metadata.json"))).mtime.toISOString(),
        referenceMode: "image",
        result: typeof metadata.score === "number" ? { marks: metadata.score, summary: metadata.summary } : null,
        pages: metadata.pages,
        usage: metadata.usage,
        raw: metadata,
        annotated: await Promise.all(evaluated.map((n) => image(join(dir, n)))),
      },
    })
  }

  const v3 = join(dir, "v3")
  for (const variant of existsSync(v3) ? (await readdir(v3)).sort() : []) {
    const vdir = join(v3, variant)
    if (!existsSync(join(vdir, "result.json"))) continue
    const result = await json(join(vdir, "result.json"))
    const files = await readdir(vdir)
    captures.push({
      ...base,
      attempt: {
        source: "prototype",
        variant,
        model: variant.split("_")[0]!,
        solvedAt: (await stat(join(vdir, "result.json"))).mtime.toISOString(),
        referenceMode: result.reference ?? "image",
        result: result.finished ?? null,
        stopReason: result.stopReason ?? null,
        error: result.error ? JSON.stringify(result.error) : null,
        pages: result.pages,
        metrics: { calls: result.calls, promptMs: result.promptMs, toolCalls: result.toolCalls, outputChars: result.outputChars, snaps: result.snaps },
        usage: result.usage,
        seconds: result.seconds ?? null,
        options: { zoomOffered: result.zoomOffered, firstScale: result.firstScale, alignTiles: result.alignTiles, reference: result.reference },
        transcript: existsSync(join(vdir, "transcript.md")) ? await readFile(join(vdir, "transcript.md"), "utf8") : null,
        raw: result,
        annotated: await Promise.all(numbered(files, "page-").map((n) => image(join(vdir, n)))),
      },
    })
  }

  for (const capture of captures) {
    try {
      const id = await saveAttempt(dataset, capture)
      if (id === null) counts.again++
      else counts.saved++
    } catch (error) {
      counts.failed++
      console.warn(`${folder} ${capture.attempt.variant || capture.attempt.source}: ${error instanceof Error ? error.message : error}`)
    }
  }
  if (counts.folders % 100 === 0) console.log(JSON.stringify(counts))
}

console.log(JSON.stringify(counts))
await dataset.close()
