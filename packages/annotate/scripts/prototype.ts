/**
 * Annotation prototype: runs the real solver loop (libfx agent + the solver's tools) on saved
 * scripts in runs/, for each A/B variant, and writes the annotated pages next to v1's output.
 *
 *   pnpm --filter @repo/annotate prototype [--snap on,off] [--preview-grid on,off] [--zoom auto,on,off] [--only <run-substring>] [--last <n>]
 *
 * Output: runs/<run>/v3/snap-<on|off>_pgrid-<on|off>/{page-N.png, result.json, transcript.md}
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { createCanvas, loadImage } from "@napi-rs/canvas"
import { createFxAgent } from "libfx/node"

import { parseSolverModel, solverModelName, solverProvider, type SolverModel } from "../src/models"
import type { ScriptFlow } from "../src/rules"
import { createSolver, type Canvas, type Platform, type ReferenceFigure, type SolverOptions } from "../src/solver"
import { cliproxyKey } from "./cliproxy-auth"
import { loadCodexCredentials, saveCodexCredentials } from "./codex-auth"

const RUNS = resolve(import.meta.dirname, "../../../runs")

const { values: args } = parseArgs({
  options: {
    snap: { type: "string", default: "on,off" },
    "preview-grid": { type: "string", default: "on,off" },
    only: { type: "string" },
    // Offer the zoom tool: auto (only on large pages), on, off; comma-separated to compare.
    zoom: { type: "string", default: "on" },
    // First-prompt page scale, comma-separated to compare: 1,2
    scale: { type: "string", default: "2" },
    // A file listing the runs to use, one per line (e.g. the runs of an earlier A/B).
    runs: { type: "string" },
    // Appended to the variant's folder name, to repeat a variant without overwriting it.
    tag: { type: "string" },
    // Only the latest n captures.
    last: { type: "string" },
    // Comma-separated models to compare, e.g. gpt-6.1-sol:low,cliproxy/gemini-4-hydrogen:high
    models: { type: "string", default: "gpt-6.1-sol:low" },
  },
})
const flagValues = (value: string) => value.split(",").map((v) => v.trim() === "on")

type Variant = SolverOptions & { model: SolverModel }
const variantName = (v: Variant) => `${solverModelName(v.model)}_snap-${v.snap ? "on" : "off"}_pgrid-${v.previewGrid ? "on" : "off"}${v.zoom && v.zoom !== "on" ? `_zoom-${v.zoom}` : ""}${v.firstScale !== 2 ? `_scale-${v.firstScale}` : ""}${args.tag ? `_${args.tag}` : ""}`

/** @napi-rs/canvas as the solver's canvas platform. */
const platform: Platform = {
  createCanvas: (w, h) => createCanvas(w, h) as unknown as Canvas,
  encode: async (canvas, format, quality = 0.92) =>
    (await (canvas as unknown as { encode(f: string, q?: number): Promise<Buffer> }).encode(format, Math.round(quality * 100))).toString("base64"),
}

async function solve(run: string, maxScore: number, variant: Variant, flow?: ScriptFlow) {
  const dir = join(RUNS, run)
  const files = (await readdir(dir)).filter((f) => /^student-script-original-\d+\.(png|jpe?g)$/.test(f)).sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]))
  const images = await Promise.all(files.map((f) => loadImage(join(dir, f))))
  // `finish` ends the turn at once: no closing message, one round trip saved.
  const finished = new AbortController()
  // The sample answer's own images, as the extension saved them (runs from before have none).
  const { figures: saved = [] } = JSON.parse(await readFile(join(dir, "metadata.json"), "utf8")) as { figures?: { file: string; rect: ReferenceFigure["rect"] }[] }
  const figures = await Promise.all(saved.map(async (f) => ({ image: await loadImage(join(dir, f.file)), rect: f.rect })))
  const solver = createSolver({ platform, pages: images, reference: await loadImage(join(dir, "reference.png")), figures, options: variant, onFinish: () => finished.abort() })
  const reference = (await readFile(join(dir, "reference.png"))).toString("base64")
  const log: string[] = [`# ${run} — ${variantName(variant)}\n`]

  const agent = createFxAgent({
    // Variants run side by side in one process; libfx needs a distinct name per configuration.
    name: `${variantName(variant)}.${run}`.slice(0, 64),
    ...solverProvider(variant.model, { codex: { credentials: loadCodexCredentials, onCredentials: saveCodexCredentials }, cliproxyKey }),
    instructions: solver.instructions,
    tools: solver.tools,
  })

  const started = Date.now()
  let toolCalls = 0
  const turn = agent.session().prompt(await solver.prompt({ reference, referenceMimeType: "image/png", maxMarks: maxScore, flow }), { signal: finished.signal })
  try {
    for await (const event of turn) {
      if (event.type === "tool_start") toolCalls++
      if (event.type === "tool_start") log.push(`\n**${event.name}** \`${JSON.stringify(event.input)}\` (+${Math.round((Date.now() - started) / 1000)}s)`)
      if (event.type === "tool_end" && event.isError) log.push(`  ⚠ ${event.content}`)
      if (event.type === "text_delta") log.push(event.delta)
    }
  } catch (error) {
    if (!solver.result()) throw error
  }
  const result = await turn.result.catch((error: unknown) => ({ stopReason: "error", error: { message: String(error) }, usage: undefined }))
  await agent.close()

  const out = join(dir, "v3", variantName(variant))
  await mkdir(out, { recursive: true })
  const snaps = { total: 0, snapped: 0 }
  for (const [i, { canvas, placed }] of solver.rendered().entries()) {
    await writeFile(join(out, `page-${i + 1}.png`), Buffer.from(await platform.encode(canvas, "png"), "base64"))
    for (const p of placed) if (["underline", "circle", "tick", "cross"].includes(p.mark.kind)) {
      snaps.total++
      if (p.snapped) snaps.snapped++
    }
  }
  const summary = {
    run,
    variant: variantName(variant),
    finished: solver.result(),
    v1Score: JSON.parse(await readFile(join(dir, "metadata.json"), "utf8")).score,
    maxScore,
    seconds: Math.round((Date.now() - started) / 1000),
    toolCalls,
    zoomOffered: solver.zoom,
    firstScale: variant.firstScale ?? 1,
    outputChars: log.join("").length,
    stopReason: result.stopReason,
    error: result.error,
    usage: result.usage,
    snaps,
    pages: solver.pages(),
  }
  await writeFile(join(out, "result.json"), JSON.stringify(summary, null, 2))
  await writeFile(join(out, "transcript.md"), log.join(""))
  return summary
}

// --- main ---------------------------------------------------------------------------------------

// The same script was captured more than once; keep the latest capture of each.
const byScript = new Map<string, string>()
for (const run of (await readdir(RUNS)).sort()) {
  if (args.only && !run.includes(args.only)) continue
  // Other folders live in runs/ too (the driver eval's reports); a capture has metadata.json.
  if (!existsSync(join(RUNS, run, "metadata.json"))) continue
  byScript.set(run.replace(/^[\d_-]+-exam-/, ""), run)
}

const variants: Variant[] = []
for (const spec of args.models.split(",")) {
  const model = parseSolverModel(spec)
  for (const snap of flagValues(args.snap))
    for (const previewGrid of flagValues(args["preview-grid"]))
      for (const zoom of args.zoom.split(",").map((z) => z.trim() as Variant["zoom"]))
        for (const firstScale of args.scale.split(",").map(Number)) variants.push({ snap, previewGrid, zoom, firstScale, model })
}

const listed = args.runs ? new Set((await readFile(args.runs, "utf8")).split("\n").map((l) => l.trim()).filter(Boolean)) : null
const chosen = listed ? [...byScript.values()].filter((run) => listed.has(run)) : args.last ? [...byScript.values()].slice(-Number(args.last)) : [...byScript.values()]
for (const run of chosen) {
  const { maxScore, flow } = JSON.parse(await readFile(join(RUNS, run, "metadata.json"), "utf8")) as { maxScore: number; flow?: ScriptFlow }
  const results = await Promise.allSettled(variants.map((v) => solve(run, maxScore, v, flow)))
  for (const [i, r] of results.entries()) {
    const name = `${run} ${variantName(variants[i]!)}`
    if (r.status === "rejected") console.log(`✗ ${name}: ${r.reason}`)
    else {
      const f = r.value.finished as { marks?: number; confidence?: number } | null
      console.log(`✓ ${name}: ${f?.marks ?? "?"}/${maxScore} (v1 ${r.value.v1Score}), conf ${f?.confidence ?? "?"}, snapped ${r.value.snaps.snapped}/${r.value.snaps.total}, ${r.value.seconds}s, ${r.value.toolCalls} tool calls, ${JSON.stringify(r.value.usage)}, ${r.value.stopReason}`)
    }
  }
}
