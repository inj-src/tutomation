import { createStore, del, get, set } from "idb-keyval"

import { RUNS_URL } from "../dev/runs-url"
import type { Flow } from "./messages"

/**
 * Every graded script, kept in the extension's IndexedDB so it outlives the
 * side panel (the fx workspace is in memory only), so a grade can be looked
 * into later: the question, the pages, the solver's result and the annotated
 * pages. The dev build also sends each one to the runs server that runs with
 * `pnpm dev`, which writes it to the repo's `runs/` folder.
 */
const store = createStore("tutomation-runs", "runs")
const INDEX = "index"
/** Oldest runs are dropped past this; a run is about 1-3 MB of images. */
const MAX_RUNS = 200

export interface KeptFile {
  name: string
  bytes: Uint8Array
}

export interface KeptRun {
  id: string
  /** The portal's question key, `examId~courseId~subjectId~set~serial~version`. */
  entry: string
  flow: Flow
  maxMarks: number
  savedAt: string
  reference: KeptFile
  /** The question's and sample answer's own images, and where each sits on the reference. */
  figures?: (KeptFile & { rect: { x: number; y: number; width: number; height: number }; src: string; source: string })[]
  pages: KeptFile[]
  /** solution.json and the annotated pages, as the workspace wrote them. */
  outputs: KeptFile[]
}

interface IndexEntry {
  id: string
  savedAt: string
}

const runKey = (id: string) => `run:${id}`

/** Saves (or replaces, after a re-solve) one run. Never throws: losing the copy must not fail the grade. */
export async function keepRun(run: Omit<KeptRun, "savedAt">) {
  try {
    const savedAt = new Date().toISOString()
    await set(runKey(run.id), { ...run, savedAt } satisfies KeptRun, store)
    const index = ((await get<IndexEntry[]>(INDEX, store)) ?? []).filter((e) => e.id !== run.id)
    index.push({ id: run.id, savedAt })
    const dropped = index.splice(0, Math.max(0, index.length - MAX_RUNS))
    await set(INDEX, index, store)
    await Promise.all(dropped.map((e) => del(runKey(e.id), store)))
    if (import.meta.env.DEV) await sendToDisk({ ...run, savedAt })
  } catch (error) {
    console.warn("Could not keep the run", run.id, error)
  }
}

/** Dev build only: the runs server writes the run to `runs/`. Quiet when it is not running. */
async function sendToDisk(run: KeptRun) {
  const form = new FormData()
  const file = (f: KeptFile) => new File([f.bytes as Uint8Array<ArrayBuffer>], f.name)
  const figures = (run.figures ?? []).map(({ rect, src, source }) => ({ rect, src, source }))
  form.append("run", JSON.stringify({ id: run.id, entry: run.entry, flow: run.flow, maxMarks: run.maxMarks, savedAt: run.savedAt, figures }))
  form.append("reference", file(run.reference))
  for (const figure of run.figures ?? []) form.append("figure", file(figure))
  for (const page of run.pages) form.append("page", file(page))
  for (const output of run.outputs) form.append("output", file(output))
  try {
    const response = await fetch(RUNS_URL, { method: "POST", body: form, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) console.warn("The runs server refused run", run.id, await response.text())
  } catch {
    console.debug("Runs server not reachable; run", run.id, "is kept in the extension only.")
  }
}

export async function countRuns() {
  return ((await get<IndexEntry[]>(INDEX, store)) ?? []).length
}
