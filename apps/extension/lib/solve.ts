import { createSolver, DEFAULT_SOLVER_OPTIONS, firstScaleOf, questionCacheKey, solverModelName, solverProvider, withPromptCacheKey, type Canvas, type Platform, type SolverResult } from "@repo/annotate"
import { createTraceRecorder, type Trace } from "@repo/dataset/trace"
import { createFxAgent } from "libfx/browser"

import { activity } from "./activity"
import type { Flow } from "./messages"
import { freshCredentials, saveCredentials } from "./chatgpt-auth"
import { memoizeStartupFetches, newStartupMemo } from "./fetch-memo"
import { failFastFetch, MODEL_REPLY_MS, ModelLimitError, NO_REPLY, serverRefusal } from "./model-limits"
import { solverModel } from "./settings"

/** The CLI proxy's client key, from `WXT_CLIPROXY_API_KEY` in apps/extension/.env.local (not committed). */
function cliproxyKey() {
  const key = import.meta.env.WXT_CLIPROXY_API_KEY as string | undefined
  if (!key) throw new Error("The solver runs through the CLI proxy, but WXT_CLIPROXY_API_KEY is not set in apps/extension/.env.local.")
  return key
}

/**
 * The solver grades with one `grade` call that gives credit per point of the mark distribution (given, available and a short reason),
 * then the total as their sum, then the annotation rows. On 60 fresh scans it matched the full annotate-then-finish
 * format's quality with 45% fewer output tokens and 34% less model time (packages/annotate SolverOptions.compactSteps).
 */
const SOLVER_OPTIONS = { ...DEFAULT_SOLVER_OPTIONS, compactGrade: true, compactSteps: true }

/** libfx takes at most 8 images per prompt: the reference plus up to 7 pages. */
const MAX_PAGES = 7

const limitedFetch = failFastFetch()
/** The Codex version and model list, kept across solves (lib/fetch-memo.ts). */
const startupMemo = newStartupMemo()

/**
 * The browser's OffscreenCanvas as the solver's canvas platform. In a page, Chromium runs
 * `convertToBlob` (and `toBlob`) in the page's idle time, waiting up to 1 s for it and then up to 5.7 s
 * more: preparing the prompt took 0.05 s, 1.05 s or 6.75 s, nothing between, and 71% of scripts hit a
 * wait. `toDataURL` encodes at once, so the side panel copies the canvas to a page canvas and uses it.
 */
const platform: Platform = {
  createCanvas: (width, height) => new OffscreenCanvas(width, height) as unknown as Canvas,
  async encode(canvas, format, quality = 0.92) {
    const source = canvas as unknown as OffscreenCanvas
    if (typeof document === "undefined") {
      const blob = await source.convertToBlob({ type: `image/${format}`, quality })
      return toBase64(new Uint8Array(await blob.arrayBuffer()))
    }
    const page = document.createElement("canvas")
    page.width = source.width
    page.height = source.height
    page.getContext("2d")!.drawImage(source, 0, 0)
    const url = page.toDataURL(`image/${format}`, quality)
    page.width = page.height = 0
    return url.slice(url.indexOf(",") + 1)
  },
}

export function toBase64(bytes: Uint8Array) {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768))
  return btoa(binary)
}

export const fromBase64 = (data: string) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0))

export interface SolveInput {
  scriptId: string
  /** In-branch (scanned) or online written (phone photos): picks the comment for an answer to the wrong question. */
  flow: Flow
  maxMarks: number
  reference: { bytes: Uint8Array; mimeType: string }
  pages: { bytes: Uint8Array; mimeType: string }[]
  note?: string
  signal?: AbortSignal
  /** A solve that failed, with how far it got: for the training dataset. */
  onFailure?: (failure: { error: string; model: string; metrics: SolveMetrics; trace: Trace }) => void
}

export interface SolveOutput {
  result: SolverResult
  /** Annotated pages as JPEG, the format the portal's own editor submits. */
  annotated: Uint8Array[]
  pages: ReturnType<ReturnType<typeof createSolver>["pages"]>
  seconds: number
  usage: unknown
  /** Which model graded it, e.g. `gpt-6.1-terra-medium`. */
  model: string
  /** How the solve went, for later decisions about the solver: see `SolveMetrics`. */
  metrics: SolveMetrics
  /** Every model request and reply as sent and received, and each tool call: kept for the training dataset. */
  trace: Trace
}

/** Per-script measurements kept in solution.json (and runs/). Times in ms. */
export interface SolveMetrics {
  model: string
  zoomOffered: boolean
  /** How much the pages were enlarged in the first prompt (see the solver's \`firstScale\`). */
  firstScale: number[]
  /** The pages as sent: pixel size and file bytes. */
  pages: { width: number; height: number; bytes: number }[]
  referenceBytes: number
  /** Each model call: when it started (from the solve's start), how long to its first output and to its end, and its tokens. */
  calls: {
    at: number
    firstOutputMs: number | null
    ms: number
    finish: string | null
    error: string | null
    tools: string[]
    usage: { input: number | null; cacheRead: number | null; output: number | null; reasoning: number | null } | null
  }[]
  /** Each tool run: its name, page and time. */
  tools: { name: string; page: number | null; ms: number }[]
  totals: { input: number; cacheRead: number; output: number; reasoning: number; modelMs: number; toolMs: number }
  /** Building the first prompt (grid overlays, JPEG encoding) and rendering the annotated pages. */
  promptMs: number
  renderMs: number
  totalMs: number
}

/** Grades one scraped script with a fresh solver agent and renders its annotated pages. */
export async function solveScript(input: SolveInput): Promise<SolveOutput> {
  if (input.pages.length > MAX_PAGES) throw new Error(`The script has ${input.pages.length} pages; the solver takes at most ${MAX_PAGES}.`)
  const images = await Promise.all(input.pages.map((p) => createImageBitmap(new Blob([p.bytes as BlobPart], { type: p.mimeType }))))
  // `grade` ends the turn at once: no closing message, one round trip saved.
  const finished = new AbortController()
  // A model call that never starts answering (the plan's usage limit) ends the solve with the reason.
  const stuck = new AbortController()
  let stuckWhy: string | null = null
  let resetAt: number | undefined
  const giveUp = (why: string, at?: number) => {
    stuckWhy ??= why
    resetAt ??= at
    stuck.abort()
  }
  // The teacher's pick in the side panel (default gpt-6.1-terra medium); a change applies from the next script.
  const model = await solverModel()
  const solver = createSolver({ platform, pages: images, options: SOLVER_OPTIONS, onFinish: () => finished.abort() })
  const started = Date.now()
  const metrics: SolveMetrics = {
    model: solverModelName(model),
    zoomOffered: solver.zoom,
    firstScale: images.map((image) => firstScaleOf(image, SOLVER_OPTIONS.firstScale, SOLVER_OPTIONS.alignTiles)),
    pages: images.map((image, i) => ({ width: image.width, height: image.height, bytes: input.pages[i]!.bytes.length })),
    referenceBytes: input.reference.bytes.length,
    calls: [],
    tools: [],
    totals: { input: 0, cacheRead: 0, output: 0, reasoning: 0, modelMs: 0, toolMs: 0 },
    promptMs: 0,
    renderMs: 0,
    totalMs: 0,
  }
  const open = new Map<number, { at: number; first: number | null; timer: ReturnType<typeof setTimeout> }>()
  const toolsOpen = new Map<string, { name: string; page: number | null; at: number }>()
  const recorder = createTraceRecorder(started)
  // Recorded innermost, so the trace holds each request exactly as sent, cache key included.
  // The two startup lookups come from memory after the first solve (outside the recorder: a kept answer was never sent).
  const cached = memoizeStartupFetches(withPromptCacheKey(recorder.fetch(limitedFetch), await questionCacheKey(solverModelName(model), input.reference.bytes)), startupMemo)
  const agent = createFxAgent({
    name: "solver",
    ...solverProvider(model, { codex: { credentials: freshCredentials, onCredentials: saveCredentials }, cliproxyKey }),
    instructions: solver.instructions,
    tools: solver.tools,
    fetch: (request, init) =>
      cached(request, init).catch((error: unknown) => {
        if (error instanceof ModelLimitError) giveUp(error.message, error.resetAt)
        throw error
      }),
    hooks: {
      onEvent(event) {
        const now = event.timestamp
        if (event.type === "model.start") {
          open.set(event.data.modelCallId, { at: now, first: null, timer: setTimeout(() => giveUp(NO_REPLY), MODEL_REPLY_MS) })
        } else if (event.type === "model.output_start") {
          const call = open.get(event.data.modelCallId)
          if (call) {
            call.first = now
            clearTimeout(call.timer)
          }
        } else if (event.type === "model.end") {
          const call = open.get(event.data.modelCallId)
          if (!call) return
          clearTimeout(call.timer)
          open.delete(event.data.modelCallId)
          const u = event.data.usage
          metrics.calls.push({
            at: call.at - started,
            firstOutputMs: call.first === null ? null : call.first - call.at,
            ms: now - call.at,
            finish: event.data.finishReason ?? null,
            error: event.data.error,
            tools: (event.data.toolCalls ?? []).map((t) => t.name),
            usage: u ? { input: u.inputTokens, cacheRead: u.cacheReadTokens, output: u.outputTokens, reasoning: u.reasoningTokens } : null,
          })
          metrics.totals.input += u?.inputTokens ?? 0
          metrics.totals.cacheRead += u?.cacheReadTokens ?? 0
          metrics.totals.output += u?.outputTokens ?? 0
          metrics.totals.reasoning += u?.reasoningTokens ?? 0
          metrics.totals.modelMs += now - call.at
        }
      },
    },
  })
  const label = `solving ${input.scriptId} (${solverModelName(model)})`
  activity.set(`${label}: reading`)
  try {
    const prompt = await solver.prompt({ reference: toBase64(input.reference.bytes), referenceMimeType: input.reference.mimeType, maxMarks: input.maxMarks, note: input.note, flow: input.flow })
    metrics.promptMs = Date.now() - started
    const turn = agent.session().prompt(prompt, { signal: AbortSignal.any([...(input.signal ? [input.signal] : []), finished.signal, stuck.signal]) })
    try {
      for await (const event of turn) {
        recorder.onEvent(event)
        if (event.type === "tool_start") {
          const page = (event.input as { page?: number } | undefined)?.page
          activity.set(`${label}: ${event.name}${page ? ` page ${page}` : ""}`)
          toolsOpen.set(event.id, { name: event.name, page: Number(page) || null, at: Date.now() })
        } else if (event.type === "tool_end") {
          const tool = toolsOpen.get(event.id)
          if (tool) {
            toolsOpen.delete(event.id)
            metrics.tools.push({ name: tool.name, page: tool.page, ms: Date.now() - tool.at })
            metrics.totals.toolMs += Date.now() - tool.at
          }
        }
      }
    } catch (error) {
      // Ending the turn after `grade` is expected; anything else is a real failure.
      if (!solver.result()) throw stuckWhy ? new ModelLimitError(stuckWhy, resetAt) : (serverRefusal(await recorder.finish()) ?? error)
    }
    const ended = await turn.result.catch((error: unknown) => ({ stopReason: "error", error: { message: String(error) }, usage: undefined }))
    const result = solver.result()
    if (!result) {
      if (stuckWhy) throw new ModelLimitError(stuckWhy, resetAt)
      // Overloaded servers are waited out like the usage limit, not counted as a failed solve.
      const refused = serverRefusal(await recorder.finish())
      if (refused) throw refused
      throw new Error(`The solver stopped without finishing (${ended.stopReason}${ended.error ? `: ${ended.error.message}` : ""}).`)
    }
    const rendering = Date.now()
    const annotated = await Promise.all(solver.rendered().map(async ({ canvas }) => fromBase64(await platform.encode(canvas, "jpeg"))))
    metrics.renderMs = Date.now() - rendering
    metrics.totalMs = Date.now() - started
    // `grade` aborts the turn, so the turn's own usage is often empty: the hooks' per-call usage is the record.
    const usage = ended.usage ?? { inputTokens: metrics.totals.input, cacheReadTokens: metrics.totals.cacheRead, outputTokens: metrics.totals.output, reasoningTokens: metrics.totals.reasoning }
    const trace = await recorder.finish()
    return { result, annotated, pages: solver.pages(), seconds: Math.round((Date.now() - started) / 1000), usage, model: solverModelName(model), metrics, trace }
  } catch (error) {
    metrics.totalMs = Date.now() - started
    const message = error instanceof Error ? error.message : String(error)
    void recorder.finish().then((trace) => input.onFailure?.({ error: message, model: solverModelName(model), metrics, trace }))
    throw error
  } finally {
    for (const call of open.values()) clearTimeout(call.timer)
    activity.set(null)
    images.forEach((image) => image.close())
    await agent.close()
  }
}
