/**
 * Annotation prototype: runs the real solver loop (libfx agent + the solver's tools) on saved
 * scripts in runs/, for each A/B variant, and writes the annotated pages next to v1's output.
 *
 *   pnpm --filter @repo/annotate prototype [--snap on,off] [--preview-grid on,off] [--only <run-substring>]
 *
 * Output: runs/<run>/v3/snap-<on|off>_pgrid-<on|off>/{page-N.png, result.json, transcript.md}
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { createCanvas, loadImage } from "@napi-rs/canvas"
import { createFxAgent } from "libfx/node"

import { createSolver, type Canvas, type Platform, type SolverOptions } from "../src/solver"
import { loadCodexCredentials, saveCodexCredentials } from "./codex-auth"

const RUNS = resolve(import.meta.dirname, "../../../runs")
const MODEL = { id: "gpt-6.1-sol", effort: "high" as const }

const { values: args } = parseArgs({
  options: {
    snap: { type: "string", default: "on,off" },
    "preview-grid": { type: "string", default: "on,off" },
    only: { type: "string" },
  },
})
const flagValues = (value: string) => value.split(",").map((v) => v.trim() === "on")

type Variant = SolverOptions
const variantName = (v: Variant) => `snap-${v.snap ? "on" : "off"}_pgrid-${v.previewGrid ? "on" : "off"}`

/** @napi-rs/canvas as the solver's canvas platform. */
const platform: Platform = {
  createCanvas: (w, h) => createCanvas(w, h) as unknown as Canvas,
  encode: async (canvas, format) => (await (canvas as unknown as { encode(f: string, q?: number): Promise<Buffer> }).encode(format, 95)).toString("base64"),
}

async function solve(run: string, maxScore: number, variant: Variant) {
  const dir = join(RUNS, run)
  const files = (await readdir(dir)).filter((f) => /^student-script-original-\d+\.png$/.test(f)).sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]))
  const images = await Promise.all(files.map((f) => loadImage(join(dir, f))))
  const solver = createSolver({ platform, pages: images, options: variant })
  const reference = (await readFile(join(dir, "reference.png"))).toString("base64")
  const log: string[] = [`# ${run} — ${variantName(variant)}\n`]

  const agent = createFxAgent({
    // Variants run side by side in one process; libfx needs a distinct name per configuration.
    name: `${variantName(variant)}.${run}`.slice(0, 64),
    provider: "codex",
    credentials: loadCodexCredentials,
    onCredentials: saveCodexCredentials,
    model: MODEL,
    instructions: solver.instructions,
    tools: solver.tools,
  })

  const started = Date.now()
  const turn = agent.session().prompt(await solver.prompt({ reference, referenceMimeType: "image/png", maxMarks: maxScore }))
  for await (const event of turn) {
    if (event.type === "tool_start") log.push(`\n**${event.name}** \`${JSON.stringify(event.input)}\``)
    if (event.type === "tool_end" && event.isError) log.push(`  ⚠ ${event.content}`)
    if (event.type === "text_delta") log.push(event.delta)
  }
  const result = await turn.result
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
  byScript.set(run.replace(/^[\d_-]+-exam-/, ""), run)
}

const variants: Variant[] = []
for (const snap of flagValues(args.snap)) for (const previewGrid of flagValues(args["preview-grid"])) variants.push({ snap, previewGrid })

for (const run of byScript.values()) {
  const { maxScore } = JSON.parse(await readFile(join(RUNS, run, "metadata.json"), "utf8")) as { maxScore: number }
  const results = await Promise.allSettled(variants.map((v) => solve(run, maxScore, v)))
  for (const [i, r] of results.entries()) {
    const name = `${run} ${variantName(variants[i]!)}`
    if (r.status === "rejected") console.log(`✗ ${name}: ${r.reason}`)
    else {
      const f = r.value.finished as { marks?: number; confidence?: number } | null
      console.log(`✓ ${name}: ${f?.marks ?? "?"}/${maxScore} (v1 ${r.value.v1Score}), conf ${f?.confidence ?? "?"}, snapped ${r.value.snaps.snapped}/${r.value.snaps.total}, ${r.value.seconds}s, ${r.value.stopReason}`)
    }
  }
}
