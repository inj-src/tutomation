/**
 * Annotation prototype: runs the real solver loop (libfx agent + the solver's tools) on saved
 * scripts in runs/, for each A/B variant, and writes the annotated pages next to v1's output.
 *
 *   pnpm --filter @repo/annotate prototype --models gpt-6.1-terra:low --snap on --preview-grid off --align on --runs <held-out-list>
 *   Add --compact-grade [--steps] --palette --slim-prompt --question-languages <json> --reference-first --scale 1.5 --sharpen for the combined experiment.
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
import type { QuestionLanguage, ScriptFlow } from "../src/rules"
import { questionCacheKey, withPromptCacheKey } from "../src/cache-key"
import { createSolver, type Canvas, type Platform, type SolverOptions } from "../src/solver"
import { cliproxyKey } from "./cliproxy-auth"
import { loadCodexCredentials, saveCodexCredentials } from "./codex-auth"
import { learnPalettes } from "./comment-palette"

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
    // Trim the first-prompt scale to whole 32 px tiles: on, off, or on,off to compare.
    align: { type: "string", default: "off" },
    // How the question reaches the model: image (the screenshot), text, or image,text to compare.
    reference: { type: "string", default: "image" },
    // With text: a folder of U<set>-Q<serial>-v<version>.md files, the question and sample answer as Markdown.
    "reference-dir": { type: "string" },
    // A file listing the runs to use, one per line (e.g. the runs of an earlier A/B).
    runs: { type: "string" },
    // Appended to the variant's folder name, to repeat a variant without overwriting it.
    tag: { type: "string" },
    // Only the latest n captures.
    last: { type: "string" },
    // Comma-separated models to compare, e.g. gpt-6.1-sol:low,cliproxy/gemini-4-hydrogen:high
    models: { type: "string", default: "gpt-6.1-sol:low" },
    // One prompt cache key per question and variant, as the extension sends (off: libfx's random session per script).
    "cache-key": { type: "string", default: "on" },
    "compact-grade": { type: "boolean", default: false },
    // With --compact-grade: one credit row per mark-distribution point, with a short reason, before the total.
    steps: { type: "boolean", default: false },
    palette: { type: "boolean", default: false },
    "slim-prompt": { type: "boolean", default: false },
    "reference-first": { type: "boolean", default: false },
    sharpen: { type: "boolean", default: false },
    // A private JSON map from evaluation keys to explicitly verified question languages.
    "question-languages": { type: "string" },
    concurrency: { type: "string", default: "1" },
  },
})
const flagValues = (value: string) => value.split(",").map((v) => v.trim() === "on")
const concurrency = Number(args.concurrency)
if (![1, 2, 3].includes(concurrency)) throw new Error("--concurrency must be 1, 2 or 3")
const usageLimit = new AbortController()
const limitedFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init)
  const isResponses = request.method === "POST" && new URL(request.url).pathname.endsWith("/responses")
  if (isResponses) usageLimit.signal.throwIfAborted()
  const response = await fetch(request)
  if (isResponses && response.status === 429) usageLimit.abort(new Error("Codex refused a model request with HTTP 429"))
  return response
}

type Variant = SolverOptions & { model: SolverModel; reference?: "image" | "text" }
const experiments = { compactGrade: args["compact-grade"], compactSteps: args.steps, palette: args.palette, slimPrompt: args["slim-prompt"], referenceFirst: args["reference-first"], sharpen: args.sharpen }
const variantName = (v: Variant) => `${solverModelName(v.model)}_snap-${v.snap ? "on" : "off"}_pgrid-${v.previewGrid ? "on" : "off"}${v.zoom && v.zoom !== "on" ? `_zoom-${v.zoom}` : ""}${v.firstScale !== 2 ? `_scale-${v.firstScale}` : ""}${v.alignTiles ? "_align" : ""}${v.reference === "text" ? "_reftext" : ""}${v.compactGrade ? "_grade" : ""}${v.compactGrade && v.compactSteps ? "-steps" : ""}${v.palette ? "_palette" : ""}${v.slimPrompt ? "_slim" : ""}${v.referenceFirst ? "_reffirst" : ""}${v.sharpen ? "_sharp" : ""}${args.tag ? `_${args.tag}` : ""}`

/** @napi-rs/canvas as the solver's canvas platform. */
const platform: Platform = {
  createCanvas: (w, h) => createCanvas(w, h) as unknown as Canvas,
  encode: async (canvas, format, quality = 0.92) =>
    (await (canvas as unknown as { encode(f: string, q?: number): Promise<Buffer> }).encode(format, Math.round(quality * 100))).toString("base64"),
}

/** The question as Markdown from --reference-dir, by the run's question (its evaluation key's set, serial and version). */
async function questionText(dir: string) {
  if (!args["reference-dir"]) throw new Error("--reference text needs --reference-dir")
  const key = (JSON.parse(await readFile(join(dir, "metadata.json"), "utf8")) as { evaluationKey: string }).evaluationKey.split("~")
  return readFile(join(args["reference-dir"], `U${key[3]}-Q${key[4]}-v${key[5]}.md`), "utf8")
}

interface CaptureMetadata {
  maxScore: number
  flow?: ScriptFlow
  evaluationKey: string
  savedAt: string
}

const metadata = async (run: string) => JSON.parse(await readFile(join(RUNS, run, "metadata.json"), "utf8")) as CaptureMetadata

async function solve(run: string, { maxScore, flow, evaluationKey }: CaptureMetadata, variant: Variant) {
  const dir = join(RUNS, run)
  const name = variantName(variant)
  if (!/^[\w.-]+$/.test(name)) throw new Error("Invalid variant folder name")
  const out = join(dir, "v3", name)
  if (existsSync(out)) throw new Error("Variant folder already exists; use --tag for a fresh run")
  const files = (await readdir(dir)).filter((f) => /^student-script-original-\d+\.(png|jpe?g)$/.test(f)).sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]))
  const images = await Promise.all(files.map((f) => loadImage(join(dir, f))))
  // A recorded grade ends the turn without a closing message.
  const finished = new AbortController()
  const referenceText = variant.reference === "text" ? await questionText(dir) : undefined
  const language = languages[evaluationKey]
  const solver = createSolver({ platform, pages: images, options: variant, flow, questionLanguage: language === "bangla" || language === "english" ? language : undefined, commentPalette: palettes.get(evaluationKey), questionText: referenceText, onFinish: () => finished.abort() })
  const referenceBytes = referenceText === undefined ? await readFile(join(dir, "reference.png")) : Buffer.from(referenceText)
  const reference = referenceText === undefined ? referenceBytes.toString("base64") : ""
  let referenceOrder: string[] | undefined
  const measureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    if (variant.referenceFirst && !referenceOrder && request.method === "POST" && new URL(request.url).pathname.endsWith("/responses")) {
      const { input } = await request.clone().json() as { input: { role?: string; content?: { type: string }[] }[] }
      referenceOrder = input.slice(0, 3).map((item) => `${item.role}:${item.content?.map((block) => block.type).join(",")}`)
    }
    return limitedFetch(request)
  }
  const agentFetch = args["cache-key"] === "on" ? withPromptCacheKey(measureFetch, await questionCacheKey(name, referenceBytes)) : measureFetch
  const log: string[] = [`# ${run} — ${variantName(variant)}\n`]
  // Each model call's time and tokens, as the extension keeps them in solution.json.
  const calls: { ms: number; tools: string[]; input: number | null; cacheRead: number | null; output: number | null }[] = []
  const callStarts = new Map<number, number>()
  const firstOutputDeadlines = new Map<number, ReturnType<typeof setTimeout>>()
  const started = Date.now()
  const prompt = await solver.prompt({ reference, referenceMimeType: "image/png", maxMarks: maxScore, flow })
  const promptMs = Date.now() - started

  const agent = createFxAgent({
    // Variants run side by side in one process; libfx needs a distinct name per configuration.
    name: `prototype.${crypto.randomUUID()}`,
    ...solverProvider(variant.model, { codex: { credentials: loadCodexCredentials, onCredentials: saveCodexCredentials }, cliproxyKey }),
    instructions: solver.instructions,
    tools: solver.tools,
    fetch: solver.wrapFetch(agentFetch),
    hooks: {
      onEvent(event) {
        if (event.type === "model.start") {
          callStarts.set(event.data.modelCallId, event.timestamp)
          firstOutputDeadlines.set(event.data.modelCallId, setTimeout(() => usageLimit.abort(new Error("No model output for 120 seconds; stopped the benchmark")), 120_000))
        }
        if (event.type === "model.output_start" || event.type === "model.end") {
          clearTimeout(firstOutputDeadlines.get(event.data.modelCallId))
          firstOutputDeadlines.delete(event.data.modelCallId)
        }
        if (event.type !== "model.end") return
        if (/usage.limit|rate.limit|insufficient.quota/i.test(event.data.error ?? "")) usageLimit.abort(new Error("The model reported a usage or rate limit"))
        const u = event.data.usage
        calls.push({ ms: event.timestamp - (callStarts.get(event.data.modelCallId) ?? event.timestamp), tools: (event.data.toolCalls ?? []).map((t) => t.name), input: u?.inputTokens ?? null, cacheRead: u?.cacheReadTokens ?? null, output: u?.outputTokens ?? null })
      },
    },
  })

  let toolCalls = 0
  const turn = agent.session().prompt(prompt, { signal: AbortSignal.any([finished.signal, usageLimit.signal]) })
  const toolNames = new Map<string, string>()
  const attempts: { name: string; validationError: boolean }[] = []
  const consume = async () => {
    for await (const event of turn) {
      if (event.type === "tool_start") {
        toolCalls++
        toolNames.set(event.id, event.name)
        log.push(`\n**${event.name}** \`${JSON.stringify(event.input)}\` (+${Math.round((Date.now() - started) / 1000)}s)`)
      }
      if (event.type === "tool_end") {
        const content = typeof event.content === "string" ? event.content : JSON.stringify(event.content)
        const validationError = Boolean(event.isError || content?.includes("Error:"))
        attempts.push({ name: toolNames.get(event.id) ?? event.name, validationError })
        if (validationError) log.push(`  ⚠ ${content}`)
      }
      if (event.type === "text_delta") log.push(event.delta)
    }
  }
  const result = await (async () => {
    try {
      await consume().catch((error: unknown) => { if (!solver.result()) throw error })
      return await turn.result.catch((error: unknown) => ({ stopReason: "error", error: { message: String(error) }, usage: undefined }))
    } finally {
      for (const timer of firstOutputDeadlines.values()) clearTimeout(timer)
      await agent.close()
    }
  })()

  await mkdir(join(dir, "v3"), { recursive: true })
  await mkdir(out)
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
    attempts,
    zoomOffered: solver.zoom,
    firstScale: variant.firstScale ?? 1,
    ...experiments,
    paletteSize: palettes.get(evaluationKey)?.length ?? 0,
    referenceOrder,
    alignTiles: variant.alignTiles ?? false,
    reference: variant.reference ?? "image",
    promptMs,
    calls,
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
const matchingScripts = new Map<string, string>()
for (const run of (await readdir(RUNS)).sort()) {
  // Other folders live in runs/ too (the driver eval's reports); a capture has metadata.json.
  if (!existsSync(join(RUNS, run, "metadata.json"))) continue
  const script = run.replace(/^[\d_-]+-exam-/, "")
  byScript.set(script, run)
  if (!args.only || run.includes(args.only)) matchingScripts.set(script, run)
}

const variants: Variant[] = []
for (const spec of args.models.split(",")) {
  const model = parseSolverModel(spec)
  if (experiments.referenceFirst && model.via !== "codex") throw new Error("--reference-first requires a Responses API model")
  for (const snap of flagValues(args.snap))
    for (const previewGrid of flagValues(args["preview-grid"]))
      for (const zoom of args.zoom.split(",").map((z) => z.trim() as Variant["zoom"]))
        for (const firstScale of args.scale.split(",").map(Number))
          for (const alignTiles of flagValues(args.align))
            for (const reference of args.reference.split(",").map((r) => r.trim() as "image" | "text")) variants.push({ snap, previewGrid, zoom, firstScale, alignTiles, reference, model, ...experiments })
}

const listed = args.runs ? new Set((await readFile(args.runs, "utf8")).split("\n").map((l) => l.trim()).filter(Boolean)) : null
const available = [...matchingScripts.values()].sort()
const chosen = listed ? available.filter((run) => listed.has(run)) : args.last ? available.slice(-Number(args.last)) : available
const languages: Record<string, unknown> = args["question-languages"] ? JSON.parse(await readFile(args["question-languages"], "utf8")) : {}
const paletteCapture = async (run: string) => {
  const { evaluationKey: question, savedAt } = await metadata(run)
  return { run, question, savedAt }
}
const palettes = new Map<string, string[]>()
if (experiments.palette) {
  const captures = []
  for (const run of byScript.values()) captures.push(await paletteCapture(run))
  const learned = await learnPalettes(RUNS, captures, await Promise.all(chosen.map(paletteCapture)))
  for (const [question, palette] of learned) palettes.set(question, palette)
}
const work = chosen.flatMap((run, index) => variants.map((variant) => ({ run, index, variant })))
const queue = work.values()
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (const { run, index, variant } of queue) {
    if (usageLimit.signal.aborted) return
    const name = `Script ${index + 1} ${variantName(variant)}`
    try {
      const capture = await metadata(run)
      const { maxScore } = capture
      const summary = await solve(run, capture, variant)
      const f = summary.finished
      if (f) console.log(`✓ ${name}: ${f.marks}/${maxScore}, conf ${f.confidence}, ${summary.seconds}s, ${summary.toolCalls} tool calls, ${summary.stopReason}`)
      else console.log(`✗ ${name}: no grade recorded (${summary.stopReason})`)
    } catch (error) {
      console.log(`✗ ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}))
if (usageLimit.signal.aborted) {
  console.error(usageLimit.signal.reason.message)
  process.exitCode = 2
}
