import { defineCommand } from "just-bash/browser"

import type { Category, Entry, Evaluation } from "./messages"
import { ask, captureRegion, download, goTo, portalTab, PORTAL } from "./portal"

/**
 * The driver's portal commands. State lives for the side panel's lifetime:
 * the last lists shown (so `navigate 2 3` means what the driver just saw), the
 * open script, and the scripts skipped this session.
 */
interface OpenScript {
  evaluation: Evaluation
  /** Where `scrape` wrote its files, once it has run. */
  dir?: string
}

const state = {
  categories: null as Category[] | null,
  entries: new Map<number, Entry[]>(),
  open: null as OpenScript | null,
  skipped: new Map<string, string>(),
}

/** The open script, for `solve` and `submit` later. */
export const openScript = () => state.open

type Result = { stdout: string; stderr: string; exitCode: number }
const ok = (lines: string[]): Result => ({ stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 })
const fail = (message: string, exitCode = 1): Result => ({ stdout: "", stderr: `${message}\n`, exitCode })

/** Every command fails the same way: a short message the driver can act on. */
const guarded = (name: string, run: (args: string[], fs: Fs) => Promise<Result>) =>
  defineCommand(name, async (args, ctx) => {
    try {
      return await run(args, ctx.fs)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  })
type Fs = { writeFile(path: string, content: string | Uint8Array): Promise<void>; mkdir(path: string, options?: { recursive?: boolean }): Promise<void> }

const pad = (value: string | number, width: number) => String(value).padStart(width)

/** Seconds since the portal's `MM/DD/YYYY HH:mm:ss` start time (portal and browser share Bangladesh time). */
export function secondsSince(start: string) {
  const m = start.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!m) return null
  const [, mo, d, y, h, mi, s] = m.map(Number)
  return Math.round((Date.now() - new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime()) / 1000)
}

async function loadCategories(tabId: number) {
  state.categories = await ask(tabId, { type: "categories" })
  state.entries.clear()
  return state.categories
}

function pick<T>(list: readonly T[] | null | undefined, arg: string | undefined, what: string): T {
  const n = Number(arg)
  const item = list?.[n - 1]
  if (!Number.isInteger(n) || !item) throw new Error(`There is no ${what} ${arg}; run the listing again to see the numbers.`)
  return item
}

export const navigateCommand = guarded("navigate", async (args) => {
  const tab = await portalTab()
  const [categoryArg, entryArg] = args

  if (!categoryArg) {
    const categories = await loadCategories(tab.id)
    if (!categories.length) return ok(["No categories with pending scripts."])
    return ok([
      "#   pending  flow            exam (course)",
      ...categories.map((c, i) => `${pad(i + 1, 2)}  ${pad(c.pending, 7)}  ${c.flow.padEnd(14)}  ${c.examName} (${c.course})`),
      "",
      "Next: `navigate <#>` lists that category's questions.",
    ])
  }

  const categoryIndex = Number(categoryArg)
  const category = pick(state.categories ?? (await loadCategories(tab.id)), categoryArg, "category")
  if (!entryArg) {
    const entries = await ask(tab.id, { type: "entries", href: category.href })
    state.entries.set(categoryIndex, entries)
    if (!entries.length) return ok([`No questions pending in "${category.examName}".`])
    return ok([
      `${category.examName} (${category.flow})`,
      "#   pending  question  subject",
      ...entries.map((e, i) => `${pad(i + 1, 2)}  ${pad(e.pending, 7)}  ${e.label.padEnd(8)}  ${e.subject}`),
      "",
      `Next: \`navigate ${categoryIndex} <#>\` opens that question's next script.`,
    ])
  }

  if (category.flow !== "saq") return fail("Only SAQ categories are supported so far; pick an SAQ category.")
  const entry = pick(state.entries.get(categoryIndex), entryArg, "question")

  // As the portal's own Start button does: never open over a different running script.
  const running = await ask(tab.id, { type: "running" })
  if (running && running.key !== entry.key) {
    return fail(`Another script is running on this account (${running.key}). If it should be abandoned, run \`release\` first; otherwise finish it.`)
  }

  const url = `${PORTAL}/Teacher/SaqEvaluation/ExamSaqQuestionDisplay?${new URLSearchParams(entry.params)}`
  await goTo(tab.id, url)
  const page = await ask(tab.id, { type: "page" })
  if (page.kind === "login") return fail("The portal shows the login page. Ask the teacher to log in.")
  if (page.kind !== "evaluation") return fail(`The portal did not open a script; the tab is at ${page.url}`)
  const evaluation = await ask(tab.id, { type: "read-evaluation" })
  await ask(tab.id, { type: "hide-reference" })
  if (evaluation.key !== entry.key) return fail(`The portal opened a different question (${evaluation.key}) than asked (${entry.key}).`)
  state.open = { evaluation }
  const skippedFor = state.skipped.get(evaluation.id)
  return ok([
    `Opened script ${evaluation.id}: ${entry.label}, ${entry.subject}.`,
    `Max marks ${evaluation.marksPerQuestion}; ${evaluation.imageUrls.length} page image(s); ${evaluation.totalPendingCount} pending for this question.`,
    ...(evaluation.redirectMsg ? [`Portal message: ${evaluation.redirectMsg}`] : []),
    ...(skippedFor
      ? [`This script was skipped earlier this session (${skippedFor}). Move on to another question instead of retrying it.`]
      : ["Next: `scrape`."]),
  ])
})

export const scrapeCommand = guarded("scrape", async (_args, fs) => {
  const tab = await portalTab()
  const page = await ask(tab.id, { type: "page" })
  if (page.kind === "login") return fail("The portal shows the login page. Ask the teacher to log in.")
  if (page.kind !== "evaluation") return fail("No script is open in the Udvash tab. Use `navigate` to open one.")

  const evaluation = await ask(tab.id, { type: "read-evaluation" })
  let reference: Uint8Array | null = null
  try {
    if (evaluation.referenceRect) reference = await captureRegion(tab.id, evaluation.referenceRect)
  } finally {
    await ask(tab.id, { type: "hide-reference" })
  }
  if (!reference) return fail("Could not find the question and sample answer on the page.")
  if (!evaluation.imageUrls.length) return fail("The open script has no student images.")

  const dir = `/run/${evaluation.id}`
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(`${dir}/reference.png`, reference)
  const pages: string[] = []
  for (const [i, url] of evaluation.imageUrls.entries()) {
    const image = await download(url)
    const path = `${dir}/page-${i + 1}.${image.mimeType === "image/png" ? "png" : "jpg"}`
    await fs.writeFile(path, image.bytes)
    pages.push(path)
  }
  const elapsed = secondsSince(evaluation.evaluationStartTime)
  await fs.writeFile(
    `${dir}/script.json`,
    JSON.stringify(
      { id: evaluation.id, entry: evaluation.key, flow: evaluation.flow, maxMarks: evaluation.marksPerQuestion, startedAt: evaluation.evaluationStartTime, reference: `${dir}/reference.png`, pages },
      null,
      2,
    ),
  )
  state.open = { evaluation, dir }
  return ok([
    `Script ${evaluation.id} (${evaluation.flow}), max marks ${evaluation.marksPerQuestion}, opened ${elapsed === null ? "at an unknown time" : `${elapsed}s ago`}.`,
    `Question and sample answer: ${dir}/reference.png`,
    `Student pages: ${pages.join(", ")}`,
    `Details: ${dir}/script.json`,
  ])
})

export const releaseCommand = guarded("release", async () => {
  const tab = await portalTab()
  const result = await ask(tab.id, { type: "release" })
  if (!result.released) return fail(result.message)
  state.open = null
  return ok([result.message, "No script is running on this account now."])
})

export const skipCommand = guarded("skip", async (args) => {
  const reason = args.join(" ").trim()
  if (!reason) return fail('Give a reason: skip "<why this script is not graded>"')
  const open = state.open
  if (!open) return fail("No script is open to skip.")
  const tab = await portalTab()
  const result = await ask(tab.id, { type: "release" })
  if (!result.released) return fail(result.message)
  state.skipped.set(open.evaluation.id, reason)
  state.open = null
  return ok([`Skipped script ${open.evaluation.id}: ${reason}`, "If the portal hands it back, move on to another question."])
})
