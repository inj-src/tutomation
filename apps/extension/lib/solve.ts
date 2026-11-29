import { createSolver, DEFAULT_SOLVER_OPTIONS, solverModelName, solverProvider, type Canvas, type Platform, type SolverModel, type SolverResult } from "@repo/annotate"
import { createFxAgent } from "libfx/browser"

import { activity } from "./activity"
import type { Flow } from "./messages"
import { freshCredentials, saveCredentials } from "./chatgpt-auth"

/**
 * The solver: the stronger model, on the ChatGPT plan. Effort low: on test
 * scripts the time goes on round trips, not thinking. Gemini 4 Hydrogen (high)
 * through the CLI proxy was tried on 2026-11-25 (better comments, 2× slower,
 * stricter); its commenting pattern is now in the solver prompt. To use it:
 * `{ via: "cliproxy", id: "gemini-4-hydrogen", effort: "high" }`.
 */
const SOLVER_MODEL: SolverModel = { via: "codex", id: "gpt-6.1-terra", effort: "medium" }

/** The CLI proxy's client key, from `WXT_CLIPROXY_API_KEY` in apps/extension/.env.local (not committed). */
function cliproxyKey() {
  const key = import.meta.env.WXT_CLIPROXY_API_KEY as string | undefined
  if (!key) throw new Error("The solver runs through the CLI proxy, but WXT_CLIPROXY_API_KEY is not set in apps/extension/.env.local.")
  return key
}

/** libfx takes at most 8 images per prompt: the reference plus up to 7 pages. */
const MAX_PAGES = 7

/** The browser's OffscreenCanvas as the solver's canvas platform. */
const platform: Platform = {
  createCanvas: (width, height) => new OffscreenCanvas(width, height) as unknown as Canvas,
  async encode(canvas, format, quality = 0.92) {
    const blob = await (canvas as unknown as OffscreenCanvas).convertToBlob({ type: `image/${format}`, quality })
    return toBase64(new Uint8Array(await blob.arrayBuffer()))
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
}

export interface SolveOutput {
  result: SolverResult
  /** Annotated pages as JPEG, the format the portal's own editor submits. */
  annotated: Uint8Array[]
  pages: ReturnType<ReturnType<typeof createSolver>["pages"]>
  seconds: number
  usage: unknown
}

/** Grades one scraped script with a fresh solver agent and renders its annotated pages. */
export async function solveScript(input: SolveInput): Promise<SolveOutput> {
  if (input.pages.length > MAX_PAGES) throw new Error(`The script has ${input.pages.length} pages; the solver takes at most ${MAX_PAGES}.`)
  const images = await Promise.all(input.pages.map((p) => createImageBitmap(new Blob([p.bytes as BlobPart], { type: p.mimeType }))))
  // `finish` ends the turn at once: no closing message, one round trip saved.
  const finished = new AbortController()
  const solver = createSolver({ platform, pages: images, options: DEFAULT_SOLVER_OPTIONS, onFinish: () => finished.abort() })
  const agent = createFxAgent({
    name: "solver",
    ...solverProvider(SOLVER_MODEL, { codex: { credentials: freshCredentials, onCredentials: saveCredentials }, cliproxyKey }),
    instructions: solver.instructions,
    tools: solver.tools,
  })
  const started = Date.now()
  const label = `solving ${input.scriptId} (${solverModelName(SOLVER_MODEL)})`
  activity.set(`${label}: reading`)
  try {
    const turn = agent.session().prompt(
      await solver.prompt({ reference: toBase64(input.reference.bytes), referenceMimeType: input.reference.mimeType, maxMarks: input.maxMarks, note: input.note, flow: input.flow }),
      { signal: input.signal ? AbortSignal.any([input.signal, finished.signal]) : finished.signal },
    )
    try {
      for await (const event of turn) {
        if (event.type === "tool_start") {
          const page = (event.input as { page?: number } | undefined)?.page
          activity.set(`${label}: ${event.name}${page ? ` page ${page}` : ""}`)
        }
      }
    } catch (error) {
      // Ending the turn after `finish` is expected; anything else is a real failure.
      if (!solver.result()) throw error
    }
    const ended = await turn.result.catch((error: unknown) => ({ stopReason: "error", error: { message: String(error) }, usage: undefined }))
    const result = solver.result()
    if (!result) throw new Error(`The solver stopped without finishing (${ended.stopReason}${ended.error ? `: ${ended.error.message}` : ""}).`)
    const annotated = await Promise.all(solver.rendered().map(async ({ canvas }) => fromBase64(await platform.encode(canvas, "jpeg"))))
    return { result, annotated, pages: solver.pages(), seconds: Math.round((Date.now() - started) / 1000), usage: ended.usage }
  } finally {
    activity.set(null)
    images.forEach((image) => image.close())
    await agent.close()
  }
}
