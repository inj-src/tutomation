import { defineCommand } from "just-bash/browser"

import type { Category, Entry, Evaluation } from "./messages"
import { ask, captureRegion, download, goTo, portalTab, PORTAL } from "./portal"
import { activity } from "./activity"
import { tellDriver } from "./driver-inbox"
import { cancelJobs, outlast } from "./jobs"
import { requestApproval } from "./approval"
import { appendLog, readLog } from "./log"
import { solveScript, toBase64 } from "./solve"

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
  /** Question + sample answer PNG cached by stable `evaluation.key`, so scripts 2..N skip scroll-capture. */
  references: new Map<string, Uint8Array>(),
}

/** The open script, for `solve` and `submit` later. */
export const openScript = () => state.open

type Result = { stdout: string; stderr: string; exitCode: number }
const ok = (lines: string[]): Result => ({ stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 })
const fail = (message: string, exitCode = 1): Result => ({ stdout: "", stderr: `${message}\n`, exitCode })

/** Every command fails the same way: a short message the driver can act on. */
const guarded = (name: string, run: (args: string[], fs: Fs, signal?: AbortSignal) => Promise<Result>) =>
  defineCommand(name, async (args, ctx) => {
    try {
      return await run(args, ctx.fs, ctx.signal)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  })
type Fs = {
  writeFile(path: string, content: string | Uint8Array): Promise<void>
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>
  exists(path: string): Promise<boolean>
  readFile(path: string): Promise<string>
  readFileBuffer(path: string): Promise<Uint8Array>
}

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
  const evaluation = await ask(tab.id, { type: "read-evaluation", includeReference: false })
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

async function scrapeOpenTab(tabId: number, fs: Fs, refreshReference = false) {
  // First read without showing the reference so we can check the per-question reference cache.
  const meta = await ask(tabId, { type: "read-evaluation", includeReference: false })
  if (!meta.imageUrls.length) throw new Error("The open script has no student images.")

  let reference = refreshReference ? null : (state.references.get(meta.key) ?? null)
  let referenceCached = reference !== null
  // Start downloading student pages in parallel with any reference screenshot capture.
  const downloadsPromise = Promise.all(meta.imageUrls.map((url) => download(url)))
  if (!reference) {
    const withRef = await ask(tabId, { type: "read-evaluation", includeReference: true })
    try {
      if (withRef.referenceRect) reference = await captureRegion(tabId, withRef.referenceRect)
    } finally {
      await ask(tabId, { type: "hide-reference" })
    }
    if (!reference) throw new Error("Could not find the question and sample answer on the page.")
    state.references.set(meta.key, reference)
    referenceCached = false
  }
  const downloaded = await downloadsPromise

  const dir = `/run/${meta.id}`
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(`${dir}/reference.png`, reference)
  const pages: string[] = []
  await Promise.all(
    downloaded.map(async (image, i) => {
      const path = `${dir}/page-${i + 1}.${image.mimeType === "image/png" ? "png" : "jpg"}`
      await fs.writeFile(path, image.bytes)
      pages[i] = path
    }),
  )
  const elapsed = secondsSince(meta.evaluationStartTime)
  await fs.writeFile(
    `${dir}/script.json`,
    JSON.stringify(
      { id: meta.id, entry: meta.key, flow: meta.flow, maxMarks: meta.marksPerQuestion, startedAt: meta.evaluationStartTime, reference: `${dir}/reference.png`, pages },
      null,
      2,
    ),
  )
  state.open = { evaluation: meta, dir }
  return { evaluation: meta, dir, pages, elapsed, referenceCached }
}

export const scrapeCommand = guarded("scrape", async (args, fs) => {
  const tab = await portalTab()
  const page = await ask(tab.id, { type: "page" })
  if (page.kind === "login") return fail("The portal shows the login page. Ask the teacher to log in.")
  if (page.kind !== "evaluation") return fail("No script is open in the Udvash tab. Use `navigate` to open one.")

  const refresh = args.includes("--refresh-ref")
  const { evaluation, dir, pages, elapsed, referenceCached } = await scrapeOpenTab(tab.id, fs, refresh)
  return ok([
    `Script ${evaluation.id} (${evaluation.flow}), max marks ${evaluation.marksPerQuestion}, opened ${elapsed === null ? "at an unknown time" : `${elapsed}s ago`}.`,
    `Question and sample answer: ${dir}/reference.png${referenceCached ? " (cached)" : ""}`,
    `Student pages: ${pages.join(", ")}`,
    `Details: ${dir}/script.json`,
  ])
})

/** Compound command: open the next script for `<category> <question>`, scrape (using cached reference), and start `solve` in one turn. */
export const gradeCommand = guarded("grade", async (args, fs) => {
  const [categoryArg, entryArg] = args
  if (!categoryArg || !entryArg) return fail("Usage: grade <category> <question>")
  const tab = await portalTab()
  const categoryIndex = Number(categoryArg)
  const category = pick(state.categories ?? (await loadCategories(tab.id)), categoryArg, "category")
  if (category.flow !== "saq") return fail("Only SAQ categories are supported so far; pick an SAQ category.")
  const entry = pick(state.entries.get(categoryIndex), entryArg, "question")

  const running = await ask(tab.id, { type: "running" })
  if (running && running.key !== entry.key) {
    return fail(`Another script is running on this account (${running.key}). If it should be abandoned, run \`release\` first; otherwise finish it.`)
  }

  const url = `${PORTAL}/Teacher/SaqEvaluation/ExamSaqQuestionDisplay?${new URLSearchParams(entry.params)}`
  await goTo(tab.id, url)
  const page = await ask(tab.id, { type: "page" })
  if (page.kind === "login") return fail("The portal shows the login page. Ask the teacher to log in.")
  if (page.kind !== "evaluation") return fail(`The portal did not open a script; the tab is at ${page.url}`)

  const meta = await ask(tab.id, { type: "read-evaluation", includeReference: false })
  if (meta.key !== entry.key) return fail(`The portal opened a different question (${meta.key}) than asked (${entry.key}).`)
  state.open = { evaluation: meta }
  const skippedFor = state.skipped.get(meta.id)
  if (skippedFor) {
    return ok([
      `Opened script ${meta.id}: ${entry.label}, ${entry.subject}.`,
      `This script was skipped earlier this session (${skippedFor}). Move on to another question instead of retrying it.`,
    ])
  }

  const { evaluation, dir } = await scrapeOpenTab(tab.id, fs)
  const max = evaluation.marksPerQuestion
  if (await fs.exists(`${dir}/solution.json`)) {
    const saved = JSON.parse(await fs.readFile(`${dir}/solution.json`)) as { result: { marks: number; confidence: number; summary: string } }
    return ok([`Already solved script ${evaluation.id}: ${saved.result.marks}/${max}, confidence ${saved.result.confidence}. ${saved.result.summary}`, "Next: `submit`."])
  }

  return outlast(
    `solve:${evaluation.id}:`,
    (signal) => runSolve({ open: { evaluation, dir }, note: undefined, fs, signal }),
    () =>
      ok([
        `Opened & scraped script ${evaluation.id} (${entry.label}); grading is still running (${activity.current() ?? "starting"}).`,
        "End your turn now. The result will arrive as a [tutomation] message; continue from it. Do not open another script meanwhile.",
      ]),
    (outcome) => tellDriver(lateText(`Grading script ${evaluation.id}`, outcome)),
  )
})

export const releaseCommand = guarded("release", async () => {
  const tab = await portalTab()
  const result = await ask(tab.id, { type: "release" })
  if (!result.released) return fail(result.message)
  cancelJobs()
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
  cancelJobs()
  state.skipped.set(open.evaluation.id, reason)
  state.open = null
  return ok([`Skipped script ${open.evaluation.id}: ${reason}`, "If the portal hands it back, move on to another question."])
})

/** Below this the driver must stop and ask: the grade is a guess. */
const MIN_CONFIDENCE = 0.6

const mimeOf = (path: string) => (path.endsWith(".png") ? "image/png" : "image/jpeg")

export const solveCommand = guarded("solve", async (args, fs) => {
  const noteAt = args.indexOf("--note")
  const note = noteAt >= 0 ? args.slice(noteAt + 1).join(" ").trim() : undefined
  const open = state.open
  if (!open?.dir) return fail("Nothing to solve: open a script with `navigate`, then run `scrape`.")
  const dir = open.dir
  const max = open.evaluation.marksPerQuestion

  // Solutions are kept per script: a reopened script is not graded twice unless the teacher asks.
  if (!note && (await fs.exists(`${dir}/solution.json`))) {
    const saved = JSON.parse(await fs.readFile(`${dir}/solution.json`)) as { result: { marks: number; confidence: number; summary: string } }
    return ok([`Already solved: ${saved.result.marks}/${max}, confidence ${saved.result.confidence}. ${saved.result.summary}`, `Details: ${dir}/solution.json`])
  }

  return outlast(
    `solve:${open.evaluation.id}:${note ?? ""}`,
    (signal) => runSolve({ open: { ...open, dir }, note, fs, signal }),
    () =>
      ok([
        `Grading script ${open.evaluation.id} is still running (${activity.current() ?? "starting"}).`,
        "End your turn now. The result will arrive as a [tutomation] message; continue from it. Do not open another script meanwhile.",
      ]),
    (outcome) => tellDriver(lateText(`Grading script ${open.evaluation.id}`, outcome)),
  )
})

/** One message for the driver from a job that finished after its command answered. */
function lateText(what: string, outcome: { result: Result } | { error: unknown }) {
  if ("error" in outcome) return `${what} failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
  const { stdout, stderr, exitCode } = outcome.result
  return exitCode === 0 ? stdout : `${what} failed: ${stderr || stdout}`
}

async function runSolve({ open, note, fs, signal }: { open: Required<OpenScript>; note: string | undefined; fs: Fs; signal: AbortSignal }): Promise<Result> {
  const { dir } = open
  const max = open.evaluation.marksPerQuestion
  const script = JSON.parse(await fs.readFile(`${dir}/script.json`)) as { reference: string; pages: string[] }
  const output = await solveScript({
    scriptId: open.evaluation.id,
    flow: open.evaluation.flow,
    maxMarks: max,
    reference: { bytes: await fs.readFileBuffer(script.reference), mimeType: mimeOf(script.reference) },
    pages: await Promise.all(script.pages.map(async (path) => ({ bytes: await fs.readFileBuffer(path), mimeType: mimeOf(path) }))),
    note,
    signal,
  })
  const annotated: string[] = []
  for (const [i, bytes] of output.annotated.entries()) {
    const path = `${dir}/annotated-${i + 1}.jpg`
    await fs.writeFile(path, bytes)
    annotated.push(path)
  }
  const { result } = output
  await fs.writeFile(`${dir}/solution.json`, JSON.stringify({ result, note, pages: output.pages, annotated, seconds: output.seconds, usage: output.usage }, null, 2))

  const problems = [
    ...(result.marks < 0 || result.marks > max ? [`marks ${result.marks} are outside 0–${max}`] : []),
    ...(result.confidence < MIN_CONFIDENCE ? [`confidence ${result.confidence} is below ${MIN_CONFIDENCE}`] : []),
    ...(result.flags.length ? [`flags: ${result.flags.join(", ")}`] : []),
  ]
  return ok([
    `Solved script ${open.evaluation.id} in ${output.seconds}s: ${result.marks}/${max}, confidence ${result.confidence}.`,
    result.summary,
    `Annotated pages: ${annotated.join(", ")}`,
    ...(problems.length
      ? [`STOP: ${problems.join("; ")}. Tell the teacher in one or two sentences and wait; if the script is unusable, \`skip\` it.`]
      : ["Next: `submit` (the teacher approves it in the portal tab)."]),
  ])
}

const dataUrl = (bytes: Uint8Array, mimeType: string) => `data:${mimeType};base64,${toBase64(bytes)}`

/**
 * STUB: shows the teacher the review dialog and records the decision, but
 * never sends marks to the portal. Real submission is added deliberately
 * later, once the teacher has checked the dialog.
 */
export const submitCommand = guarded("submit", async (_args, fs) => {
  const open = state.open
  if (!open?.dir || !(await fs.exists(`${open.dir}/solution.json`))) return fail("Nothing to submit: run `solve` on the open script first.")
  const dir = open.dir
  return outlast(
    `submit:${open.evaluation.id}`,
    (signal) => runSubmit({ open: { ...open, dir }, fs, signal }),
    () =>
      ok([
        `The review of script ${open.evaluation.id} is open in the portal tab, waiting for the teacher.`,
        "End your turn now. The teacher's decision will arrive as a [tutomation] message; continue from it. Do not open another script meanwhile.",
      ]),
    (outcome) => tellDriver(lateText(`The review of script ${open.evaluation.id}`, outcome)),
  )
})

async function runSubmit({ open, fs, signal }: { open: Required<OpenScript>; fs: Fs; signal: AbortSignal }): Promise<Result> {
  const { dir, evaluation } = open
  const solution = JSON.parse(await fs.readFile(`${dir}/solution.json`)) as {
    result: { marks: number; confidence: number; flags: string[]; summary: string }
    annotated: string[]
    seconds: number
  }
  const script = JSON.parse(await fs.readFile(`${dir}/script.json`)) as { reference: string }

  const decision = await requestApproval(
    {
      scriptId: evaluation.id,
      label: evaluation.key,
      maxMarks: evaluation.marksPerQuestion,
      marks: solution.result.marks,
      confidence: solution.result.confidence,
      flags: solution.result.flags,
      summary: solution.result.summary,
      reference: dataUrl(await fs.readFileBuffer(script.reference), mimeOf(script.reference)),
      pages: await Promise.all(solution.annotated.map(async (path) => dataUrl(await fs.readFileBuffer(path), "image/jpeg"))),
    },
    signal,
  )
  await appendLog({
    at: new Date().toISOString(),
    scriptId: evaluation.id,
    entry: evaluation.key,
    maxMarks: evaluation.marksPerQuestion,
    solverMarks: solution.result.marks,
    decision: decision.action,
    confidence: solution.result.confidence,
    flags: solution.result.flags,
    solveSeconds: solution.seconds,
    stub: true,
  })
  if (decision.action === "approve") {
    return ok([
      `APPROVED by the teacher: ${solution.result.marks}/${evaluation.marksPerQuestion}.`,
      "Submitting is not enabled yet: nothing was sent to the portal and the script is still open.",
      "STOP here and tell the teacher. Do not try to submit any other way.",
    ])
  }
  if (decision.action === "resolve") {
    return ok([
      "The teacher wants this script graded again.",
      'Next: ask the teacher what was wrong, wait for their answer, then run `solve --note "<what they said>"`.',
    ])
  }
  const tab = await portalTab()
  const released = await ask(tab.id, { type: "release" })
  state.skipped.set(evaluation.id, "skipped by the teacher")
  state.open = null
  return ok([`The teacher skipped script ${evaluation.id}.`, released.released ? "It was released; move on." : released.message])
}

export const logCommand = guarded("log", async (args) => {
  const entries = await readLog(Number(args[0]) || 20)
  if (!entries.length) return ok(["No decisions logged yet."])
  return ok(entries.map((e) => JSON.stringify(e)))
})

/**
 * Test-only (registered when localStorage "tutomation-selftest" is set): a fake
 * 40-second grading job through the same path as `solve`, to check that a late
 * result reaches the driver as a message and the driver carries on.
 */
export const selftestCommand = guarded("selftest-late", async () =>
  outlast(
    "selftest",
    () => new Promise<Result>((resolve) => setTimeout(() => resolve(ok(["Grading script TEST finished: 2/2.5, confidence 0.9. Next: reply with the single word DONE."])), 40_000)),
    () => ok(["Grading script TEST is still running.", "End your turn now. The result will arrive as a [tutomation] message; continue from it."]),
    (outcome) => tellDriver(lateText("Grading script TEST", outcome)),
  ),
)
