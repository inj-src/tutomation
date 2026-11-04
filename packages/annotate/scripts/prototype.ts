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
import { createCanvas, loadImage, type Image } from "@napi-rs/canvas"
import { createFxAgent, type FxToolResult } from "libfx/node"

import { drawGrid, GRID_MARGIN } from "../src/grid"
import { inkMap, type InkMap } from "../src/ink"
import { drawMarks, placeMarks } from "../src/render"
import { SOLVER_INSTRUCTIONS } from "../src/solver-prompt"
import { toPx, type Ctx2D, type GridBox, type Mark } from "../src/types"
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

interface Variant {
  snap: boolean
  previewGrid: boolean
}
const variantName = (v: Variant) => `snap-${v.snap ? "on" : "off"}_pgrid-${v.previewGrid ? "on" : "off"}`

type Rotation = 0 | 90 | 180 | 270

interface Page {
  image: Image
  rotation: Rotation
  marks: Mark[]
  ink?: InkMap
}

// --- page images -----------------------------------------------------------------------------

function upright(page: Page) {
  const turned = page.rotation === 90 || page.rotation === 270
  const w = turned ? page.image.height : page.image.width
  const h = turned ? page.image.width : page.image.height
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext("2d")
  ctx.translate(w / 2, h / 2)
  ctx.rotate((page.rotation * Math.PI) / 180)
  ctx.drawImage(page.image, -page.image.width / 2, -page.image.height / 2)
  // Marks are drawn on this canvas later, in plain page pixels.
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  return canvas
}

function inkOf(page: Page) {
  if (!page.ink) {
    const canvas = upright(page)
    const image = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height)
    page.ink = inkMap({ width: image.width, height: image.height, data: image.data })
  }
  return page.ink
}

/** The page (or a crop of it) on white margins with the labelled grid. */
function withGrid(source: ReturnType<typeof upright>, units: GridBox, scale = 1) {
  const w = Math.round(source.width * scale)
  const h = Math.round(source.height * scale)
  const canvas = createCanvas(w + GRID_MARGIN * 2, h + GRID_MARGIN * 2)
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "white"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, GRID_MARGIN, GRID_MARGIN, w, h)
  drawGrid(ctx as unknown as Ctx2D, { x1: GRID_MARGIN, y1: GRID_MARGIN, x2: GRID_MARGIN + w, y2: GRID_MARGIN + h }, units)
  return canvas
}

function rendered(page: Page, variant: Variant) {
  const canvas = upright(page)
  const ctx = canvas.getContext("2d") as unknown as Ctx2D
  const placed = placeMarks(ctx, inkOf(page), page.marks, { snap: variant.snap })
  drawMarks(ctx, placed)
  return { canvas, placed }
}

const png = async (canvas: { encode(format: "png"): Promise<Buffer> }) => (await canvas.encode("png")).toString("base64")

function image(text: string, ...data: string[]): FxToolResult {
  return { type: "libfx.tool-result", text, images: data.map((d) => ({ type: "image", mimeType: "image/png", data: d })) }
}

// --- one solver run ----------------------------------------------------------------------------

const box = {
  type: "object",
  properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" } },
  required: ["x1", "y1", "x2", "y2"],
  additionalProperties: false,
}

async function solve(run: string, maxScore: number, variant: Variant) {
  const dir = join(RUNS, run)
  const files = (await readdir(dir)).filter((f) => /^student-script-original-\d+\.png$/.test(f)).sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]))
  const pages: Page[] = await Promise.all(files.map(async (f) => ({ image: await loadImage(join(dir, f)), rotation: 0 as Rotation, marks: [] })))
  const reference = (await readFile(join(dir, "reference.png"))).toString("base64")

  const pageOf = (n: unknown) => {
    const page = pages[Number(n) - 1]
    if (!page) throw new Error(`There is no page ${n}; pages are 1 to ${pages.length}.`)
    return page
  }
  let finished: Record<string, unknown> | null = null
  const log: string[] = [`# ${run} — ${variantName(variant)}\n`]

  const agent = createFxAgent({
    // Variants run side by side in one process; libfx needs a distinct name per configuration.
    name: `${variantName(variant)}.${run}`.slice(0, 64),
    provider: "codex",
    credentials: loadCodexCredentials,
    onCredentials: saveCodexCredentials,
    model: MODEL,
    instructions: SOLVER_INSTRUCTIONS,
    tools: [
      {
        name: "rotate",
        description: "Turns a page clockwise by 90, 180 or 270 degrees from its current orientation and returns it upright with the grid. Marks on that page are cleared.",
        inputSchema: { type: "object", properties: { page: { type: "integer" }, degrees: { enum: [90, 180, 270] } }, required: ["page", "degrees"], additionalProperties: false },
        idempotent: false,
        async execute({ page: n, degrees }: { page: number; degrees: Rotation }) {
          const page = pageOf(n)
          page.rotation = ((page.rotation + degrees) % 360) as Rotation
          page.marks = []
          page.ink = undefined
          return image(`Page ${n} rotated; it is now shown as it stands.`, await png(withGrid(upright(page), { x1: 0, y1: 0, x2: 100, y2: 100 })))
        },
      },
      {
        name: "zoom",
        description: "Returns a region of a page enlarged, with a finer grid labelled in the same page units.",
        inputSchema: { type: "object", properties: { page: { type: "integer" }, box }, required: ["page", "box"], additionalProperties: false },
        idempotent: true,
        async execute({ page: n, box: units }: { page: number; box: GridBox }) {
          const source = upright(pageOf(n))
          const px = toPx(units, source.width, source.height)
          const w = Math.max(1, px.x2 - px.x1)
          const h = Math.max(1, px.y2 - px.y1)
          const crop = createCanvas(w, h)
          crop.getContext("2d").drawImage(source, px.x1, px.y1, w, h, 0, 0, w, h)
          const scale = Math.min(3, 900 / w, 900 / h)
          const shown = { x1: Math.min(units.x1, units.x2), y1: Math.min(units.y1, units.y2), x2: Math.max(units.x1, units.x2), y2: Math.max(units.y1, units.y2) }
          return image(`Page ${n}, x ${shown.x1}–${shown.x2}, y ${shown.y1}–${shown.y2}, enlarged ${scale.toFixed(1)}×.`, await png(withGrid(crop, shown, scale)))
        },
      },
      {
        name: "annotate",
        description: "Sets all marks for one page, replacing earlier marks on it.",
        inputSchema: {
          type: "object",
          properties: {
            page: { type: "integer" },
            marks: {
              type: "array",
              items: {
                type: "object",
                properties: { kind: { enum: ["underline", "circle", "tick", "cross", "correct", "comment", "score"] }, box, text: { type: "string" } },
                required: ["kind", "box"],
                additionalProperties: false,
              },
            },
          },
          required: ["page", "marks"],
          additionalProperties: false,
        },
        idempotent: true,
        execute({ page: n, marks }: { page: number; marks: Mark[] }) {
          pageOf(n).marks = marks
          return `Page ${n}: ${marks.length} marks set. Call preview to check them.`
        },
      },
      {
        name: "preview",
        description: variant.previewGrid
          ? "Returns a page with its marks drawn, with the grid, so you can check placement."
          : "Returns a page exactly as it will be submitted: marks drawn, no grid.",
        inputSchema: { type: "object", properties: { page: { type: "integer" } }, required: ["page"], additionalProperties: false },
        idempotent: true,
        async execute({ page: n }: { page: number }) {
          const { canvas } = rendered(pageOf(n), variant)
          return image(`Page ${n} preview.`, await png(variant.previewGrid ? withGrid(canvas, { x1: 0, y1: 0, x2: 100, y2: 100 }) : canvas))
        },
      },
      {
        name: "finish",
        description: "Ends grading with the total marks and your assessment.",
        inputSchema: {
          type: "object",
          properties: {
            marks: { type: "number" },
            summary: { type: "string" },
            confidence: { type: "number" },
            flags: { type: "array", items: { type: "string" } },
          },
          required: ["marks", "summary", "confidence", "flags"],
          additionalProperties: false,
        },
        idempotent: true,
        execute(input: Record<string, unknown>) {
          finished = input
          return "Recorded."
        },
      },
    ],
  })

  const started = Date.now()
  const pageImages = await Promise.all(pages.map((p) => png(withGrid(upright(p), { x1: 0, y1: 0, x2: 100, y2: 100 }))))
  const turn = agent.session().prompt([
    { type: "text", text: `Maximum marks for this question: ${maxScore}. The script has ${pages.length} page(s). Image 1 is the question and sample answer; then pages 1 to ${pages.length}.` },
    { type: "image", mimeType: "image/png", data: reference },
    ...pageImages.map((data) => ({ type: "image" as const, mimeType: "image/png", data })),
  ])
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
  for (const [i, page] of pages.entries()) {
    const { canvas, placed } = rendered(page, variant)
    await writeFile(join(out, `page-${i + 1}.png`), await canvas.encode("png"))
    for (const p of placed) if (p.mark.kind !== "comment" && p.mark.kind !== "score") {
      snaps.total++
      if (p.snapped) snaps.snapped++
    }
  }
  const summary = {
    run,
    variant: variantName(variant),
    finished,
    v1Score: JSON.parse(await readFile(join(dir, "metadata.json"), "utf8")).score,
    maxScore,
    seconds: Math.round((Date.now() - started) / 1000),
    stopReason: result.stopReason,
    error: result.error,
    usage: result.usage,
    snaps,
    pages: pages.map((p, i) => ({ page: i + 1, rotation: p.rotation, marks: p.marks })),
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
