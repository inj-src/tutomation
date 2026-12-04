import { defineCommand } from "just-bash/browser"
import { REJECTIONS } from "@repo/annotate"

import { describeKey, sameQuestion, sameScript, type Category, type Decision, type Entry, type Evaluation, type Running } from "./messages"
import { ask, download, goTo, photographReference, portalSaid, portalTab, PORTAL, QUESTION_DONE, whileNavigating, whileNavigatingEarly, within } from "./portal"
import { activity } from "./activity"
import { forgetDriverMessages, tellDriver } from "./driver-inbox"
import { activeJobs, cancelJobs, outlast } from "./jobs"
import { requestApproval } from "./approval"
import { appendLog, readLog } from "./log"
import { solveThroughFailures } from "./solve-retry"
import { earlyPortalScrape, yoloMode } from "./settings"
import { keepFailedRun, keepRun } from "./runs"
import { solveScript, toBase64, type SolveMetrics, type SolveOutput } from "./solve"
import { tagMathTex } from "./math-tex"
import type { QuestionText } from "./question-text"

/**
 * The driver's portal commands. State lives for the side panel's lifetime:
 * the last lists shown (so `navigate 2 u1-q3` means what the driver just saw),
 * the open script, the scripts skipped and submitted this session.
 */
interface OpenScript {
  evaluation: Evaluation
  /** Where `scrape` wrote its files, once it has run. */
  dir?: string
  /** The tab it was opened in: its review and submit go there, even if the teacher has another portal tab in front. */
  tabId: number
}

const state = {
  categories: null as Category[] | null,
  entries: new Map<number, Entry[]>(),
  open: null as OpenScript | null,
  skipped: new Map<string, string>(),
  /** Scripts the portal confirmed this session. */
  submitted: 0,
  /** Scripts already sent to the portal this session (confirmed or not): never sent twice. */
  sent: new Set<string>(),
  /** Scripts whose submit the portal did not confirm in yolo mode, left for the teacher to check. */
  unconfirmed: [] as string[],
  /** Question + sample answer PNG cached by stable `evaluation.key`, so scripts 2..N skip scroll-capture. */
  references: new Map<string, Uint8Array>(),
  /** The question as HTML and Markdown, per question key, read with its photo; for the dataset. */
  questionTexts: new Map<string, QuestionText>(),
}

/** Where a question sits in the lists shown this session: its category number and its id there, as `grade` takes them. */
function whereIs(key: string) {
  for (const [index, entries] of state.entries) {
    const at = entries.findIndex((e) => sameQuestion(key, e.key))
    const category = state.categories?.[index - 1]
    if (at >= 0 && category) return { index, id: entryIds(entries)[at]!, category }
  }
  return null
}

/**
 * A question key in the driver's words: the category number, exam and question
 * as `navigate` lists them, so the driver can act on it. Looks in the lists
 * shown this session first, then fetches them; the portal's own serial in the
 * key is not the label the teacher sees, so it is never shown.
 */
async function nameOf(key: string, tabId: number) {
  const find = () => {
    const at = whereIs(key)
    return at && `${at.category.examName}, question ${at.id} (\`grade ${at.index} ${at.id}\`)`
  }
  try {
    const known = find()
    if (known) return known
    const categories = state.categories ?? (await loadCategories(tabId))
    for (const [i, category] of categories.entries()) {
      if (category.flow !== "saq" || state.entries.has(i + 1)) continue
      await entriesOf(tabId, i + 1, category)
      const found = find()
      if (found) return found
    }
  } catch {
    // Naming is a courtesy: the plain key below still says which exam.
  }
  return describeKey(key)
}

/** The open script, for `solve` and `submit` later. */
export const openScript = () => state.open

type Result = { stdout: string; stderr: string; exitCode: number }
const ok = (lines: string[]): Result => ({ stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 })
const fail = (message: string, exitCode = 1): Result => ({ stdout: "", stderr: `${message}\n`, exitCode })

/**
 * What the portal says now, from the tab and the account's running check
 * together. Commands act on this, not on what they remember: the teacher can
 * act in the tab, and the portal hands out scripts on its own.
 */
export type PortalView =
  | { kind: "login" }
  | { kind: "idle"; url: string }
  /** The tab shows a script that is not running on the account (let go, or already submitted). */
  | { kind: "stale"; shown: Evaluation }
  /** The tab shows the running script. */
  | { kind: "open"; shown: Evaluation; running: Running }
  /** A script is running, but the tab is not showing it. */
  | { kind: "elsewhere"; running: Running; shown: Evaluation | null }

export async function observePortal(tabId: number): Promise<PortalView> {
  const page = await ask(tabId, { type: "page" })
  if (page.kind === "login") return { kind: "login" }
  // Both read the same page and neither changes it, so they run together.
  const [shown, running] = await Promise.all([page.kind === "evaluation" ? ask(tabId, { type: "read-evaluation", includeReference: false }) : null, ask(tabId, { type: "running" })])
  if (!running) return shown ? { kind: "stale", shown } : { kind: "idle", url: page.url }
  if (shown && sameScript(running, shown)) return { kind: "open", shown, running }
  return { kind: "elsewhere", running, shown }
}

/** A review is waiting for the teacher: nothing else may be opened meanwhile. */
const reviewWaiting = () => activeJobs().some((key) => key.startsWith("submit:"))

/**
 * The workspace's own file system. A command's `ctx.fs` refuses every call
 * once that command has answered ("execution aborted"), and grading jobs write
 * their results after that, so commands use this one.
 */
let workspaceFs: Fs | null = null
export const useWorkspaceFs = (fs: Fs) => void (workspaceFs = fs)

/** The `batch` loop, while it runs: other portal commands wait for it, so nothing acts on the tab under it. */
const batch = { running: false, stopAsked: false, submitted: 0, target: 0 }
const BATCH_KEY = "batch"
/** What may run during a batch: these only read, or stop it. */
const DURING_BATCH = new Set(["batch", "status", "log"])

/** Every command fails the same way: a short message the driver can act on. */
const guarded = (name: string, run: (args: string[], fs: Fs, signal?: AbortSignal) => Promise<Result>) =>
  defineCommand(name, async (args, ctx) => {
    if (batch.running && !DURING_BATCH.has(name)) {
      return fail(`A batch is running (${batch.submitted}/${batch.target} submitted). Run \`batch stop\` first; it stops after the script it is on, and its report arrives as a [tutomation] message.`)
    }
    try {
      return await run(args, workspaceFs ?? ctx.fs, ctx.signal)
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
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1)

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

function pickCategory(list: readonly Category[], arg: string | undefined) {
  const n = Number(arg)
  const item = list[n - 1]
  if (!Number.isInteger(n) || !item) throw new Error(`There is no category ${arg}; run \`navigate\` to see the numbers.`)
  return item
}

const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
const versionTag = (version: string) => (/bangla|bengali|বাংলা/i.test(version) ? "bn" : /english/i.test(version) ? "en" : squash(version).slice(0, 2) || "v")

/**
 * What the driver types for an entry: the exam's own label, lower-cased
 * (`U2-Q16` is `u2-q16`), with `-en`/`-bn` when both versions are pending.
 */
function entryIds(entries: readonly Entry[]) {
  const base = entries.map((e) => e.label.trim().toLowerCase().replace(/\s+/g, "") || "?")
  return base.map((b, i) => (base.filter((x) => x === b).length > 1 ? `${b}-${versionTag(entries[i]!.version)}` : b))
}

/** The question number in a label: `U2-Q16` is 16. */
const questionNumber = (label: string) => Number(label.match(/q\s*-?\s*(\d+)/i)?.[1] ?? label.match(/\d+/g)?.at(-1) ?? Number.NaN)

/**
 * Finds what the driver asked for: an id as listed (`u2-q16`, `U2Q16`,
 * `u2-q16-bn`), or just the question number (`16`, `q16`) when only one
 * entry has it.
 */
function matchEntry(entries: readonly Entry[], arg: string): { entry: Entry; id: string } | { ambiguous: string[] } | null {
  const ids = entryIds(entries)
  const want = squash(arg)
  const found = (hits: Entry[]) => {
    if (hits.length === 1) return { entry: hits[0]!, id: ids[entries.indexOf(hits[0]!)]! }
    return hits.length ? { ambiguous: hits.map((h) => ids[entries.indexOf(h)]!) } : null
  }
  const number = want.match(/^(?:q|question)?(\d+)$/)?.[1]
  return (
    found(entries.filter((_e, i) => squash(ids[i]!) === want)) ??
    // `u2-q16-en` still means that entry once the other version is no longer listed.
    found(entries.filter((e) => squash(`${e.label}${versionTag(e.version)}`) === want)) ??
    found(entries.filter((e) => squash(e.label) === want)) ??
    (number ? found(entries.filter((e) => questionNumber(e.label) === Number(number))) : null)
  )
}

/** The category's pending questions, fetched now if they were not listed yet. */
async function entriesOf(tabId: number, categoryIndex: number, category: Category, refresh = false) {
  let entries = refresh ? undefined : state.entries.get(categoryIndex)
  if (!entries) {
    entries = await ask(tabId, { type: "entries", href: category.href })
    state.entries.set(categoryIndex, entries)
  }
  return entries
}

async function pickEntry(tabId: number, categoryIndex: number, category: Category, arg: string) {
  // A stale list may miss a question or still show a finished one: look again before giving up.
  const found = matchEntry(await entriesOf(tabId, categoryIndex, category), arg) ?? matchEntry(await entriesOf(tabId, categoryIndex, category, true), arg)
  if (found && "entry" in found) return found
  if (found) throw new Error(`Question ${arg} matches more than one pending entry: ${found.ambiguous.join(", ")}. Use one of these.`)
  const ids = entryIds(state.entries.get(categoryIndex) ?? [])
  throw new Error(
    ids.length
      ? `"${category.examName}" has no pending question ${arg}. Pending questions: ${ids.join(", ")}.`
      : `"${category.examName}" has no pending questions.`,
  )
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
  const category = pickCategory(state.categories ?? (await loadCategories(tab.id)), categoryArg)
  if (!entryArg) {
    const entries = await entriesOf(tab.id, categoryIndex, category, true)
    if (!entries.length) return ok([`No questions pending in "${category.examName}".`])
    const ids = entryIds(entries)
    const width = Math.max(8, ...ids.map((id) => id.length))
    return ok([
      `${category.examName} (${category.flow})`,
      `${"question".padEnd(width)}  version  pending  subject`,
      ...entries.map((e, i) => `${ids[i]!.padEnd(width)}  ${e.version.padEnd(7)}  ${pad(e.pending, 7)}  ${e.subject}`),
      "",
      category.flow === "saq"
        ? `Next: \`grade ${categoryIndex} <question>\` opens, scrapes and grades that question's next script (e.g. \`grade ${categoryIndex} ${ids[0]}\`).`
        : "This is not an SAQ category: grading it is not supported yet.",
    ])
  }

  const opened = await openNext(tab.id, categoryIndex, category, entryArg)
  if ("result" in opened) return opened.result
  const { evaluation, entry } = opened
  return ok([
    `Opened script ${evaluation.id}: question ${entry.label} (${entry.version}), ${entry.subject}.`,
    `Max marks ${evaluation.marksPerQuestion}; ${evaluation.imageUrls.length} page image(s); ${evaluation.totalPendingCount} pending for this question.`,
    ...(evaluation.redirectMsg ? [`Portal message: ${evaluation.redirectMsg}`] : []),
    "Next: `scrape`.",
  ])
})

/**
 * Opens the next script of a question, as the portal's Start button does: never
 * over a different running script. A script skipped this session that the
 * portal hands back is let go again at once, so it never blocks the account.
 */
async function openNext(tabId: number, categoryIndex: number, category: Category, entryArg: string): Promise<{ evaluation: Evaluation; entry: Entry } | { result: Result }> {
  if (category.flow !== "saq") return { result: fail("Only SAQ categories are supported so far; pick an SAQ category.") }
  if (reviewWaiting()) return { result: fail("A review is still waiting for the teacher in the portal tab. Wait for their decision before opening another script.") }
  const { entry } = await pickEntry(tabId, categoryIndex, category, entryArg)

  const blocked = async (running: Running, shown: Evaluation | null) => {
    const where = shown && sameScript(running, shown) ? ` The tab shows it (script ${shown.id}): \`grade\` grades it.` : ""
    return { result: fail(`Another script is running on this account: ${await nameOf(running.key, tabId)}.${where} Ask the teacher whether to finish it or \`release\` it.`) }
  }
  // A tab that does not answer is loaded afresh by the open below; the portal itself never opens a second script.
  const before = await observePortal(tabId).catch(() => null)
  if (before?.kind === "login") return { result: fail("The portal shows the login page. Ask the teacher to log in.") }
  if ((before?.kind === "open" || before?.kind === "elsewhere") && !sameQuestion(before.running.key, entry.key)) return await blocked(before.running, before.shown)

  const url = `${PORTAL}/Teacher/SaqEvaluation/ExamSaqQuestionDisplay?${new URLSearchParams(entry.params)}`
  await goTo(tabId, url)
  // One Start can load the display page twice (seen live): the first "complete" may not be the script yet.
  const landed = async () => {
    const deadline = Date.now() + SETTLE_MS
    for (;;) {
      const page = await ask(tabId, { type: "page" }).catch(() => null)
      const loading = !page || (page.kind === "other" && /\/ExamSaqQuestionDisplay\b/i.test(page.url))
      if (page && (!loading || Date.now() >= deadline)) return page
      if (!page && Date.now() >= deadline) throw new Error("The Udvash tab did not answer after opening the question.")
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
  }
  let page = await landed()
  if (page.kind !== "evaluation" && page.kind !== "login") {
    // A script of this very question running means the portal did open one for us: loading the page again shows it, never another.
    const running = await ask(tabId, { type: "running" })
    if (running && sameQuestion(running.key, entry.key)) {
      await goTo(tabId, url, SETTLE_MS).catch(() => {})
      page = await landed()
    }
  }
  if (page.kind === "login") return { result: fail("The portal shows the login page. Ask the teacher to log in.") }
  if (page.kind !== "evaluation") {
    // The running check cannot tell two questions of one exam apart: the portal refusing to open is how that shows.
    const running = await ask(tabId, { type: "running" })
    if (running) return blocked(running, null)
    if (QUESTION_DONE.test(portalSaid(page.url))) return { result: ok([`Question ${entry.label} has nothing more pending: the portal says every script of it is graded.`, "Next: another question, or stop."]) }
    return { result: fail(`The portal did not open a script; the tab is at ${page.url}`) }
  }
  const evaluation = await ask(tabId, { type: "read-evaluation", includeReference: false })
  if (evaluation.key !== entry.key) return { result: fail(`The portal opened a different question (${evaluation.key}) than asked (${entry.key}).`) }

  const skippedFor = state.skipped.get(evaluation.id)
  if (skippedFor) {
    const released = await letGo(tabId)
    forget()
    return {
      result: ok([
        `The portal handed back script ${evaluation.id} of question ${entry.label}, which was skipped earlier this session (${skippedFor}).`,
        released.released ? "It was let go again; nothing is running now." : `Letting it go failed: ${released.message}`,
        "This question will keep handing it back: grade a different question.",
      ]),
    }
  }
  state.open = { evaluation, tabId }
  return { evaluation, entry }
}

/**
 * Lets the running script go back to the queue: with the page's own Exit
 * button when the tab shows it, otherwise with the portal's "switch without
 * completing" call. Either way it then checks that nothing is running.
 */
async function letGo(tabId: number, expectId?: string): Promise<{ released: boolean; message: string }> {
  const page = await ask(tabId, { type: "page" })
  if (page.kind === "evaluation") {
    const shown = await ask(tabId, { type: "read-evaluation", includeReference: false })
    // Letting go of one particular script (a skip): never let go of a different one in its place.
    if (expectId && shown.id !== expectId) return { released: false, message: `The tab now shows script ${shown.id}, not ${expectId}; nothing was let go.` }
    const running = await ask(tabId, { type: "running" })
    if (running && sameScript(running, shown) && shown.flow === "saq") {
      try {
        await whileNavigating(tabId, () => ask(tabId, { type: "exit", scriptId: shown.id }))
      } catch {
        // Fall through to the portal's own switch call below.
      }
      if (!(await ask(tabId, { type: "running" }))) return { released: true, message: `Exited script ${shown.id}; it is back in the queue.` }
    }
  } else if (expectId) {
    // The tab moved away: the running check cannot say which script is running, so letting go could free the wrong one.
    const running = await ask(tabId, { type: "running" })
    if (!running) return { released: true, message: "Nothing is running on the account." }
    return { released: false, message: `The tab no longer shows script ${expectId}, and a script of ${await nameOf(running.key, tabId)} is running; nothing was let go, since it may be a different one. Ask the teacher.` }
  }
  const released = await ask(tabId, { type: "release" })
  if (!released.released) return released
  // The portal's call frees the account but leaves the tab on the script it showed, which now looks open
  // and is not: take the tab back to the list so nothing grades that page.
  if ((await ask(tabId, { type: "page" })).kind === "evaluation") await goTo(tabId, `${PORTAL}/Teacher/ScriptEvaluation/Index`).catch(() => {})
  const again = await ask(tabId, { type: "running" })
  if (again) return { released: false, message: `The portal said it let go, but a script of ${await nameOf(again.key, tabId)} is running again. Ask the teacher to check the portal.` }
  return released
}

/** The question's text for the dataset; never fails the scrape. Formulas get their TeX from the page's MathJax first. */
async function readQuestion(tabId: number) {
  await browser.scripting.executeScript({ target: { tabId }, world: "MAIN", func: tagMathTex }).catch(() => {})
  return ask(tabId, { type: "read-question" }).catch(() => null)
}

async function scrapeOpenTab(tabId: number, fs: Fs, refreshReference = false, expectId?: string) {
  const scrapeStarted = Date.now()
  // First read without showing the reference so we can check the per-question reference cache.
  const meta = await ask(tabId, { type: "read-evaluation", includeReference: false })
  if (expectId && meta.id !== expectId) throw new Error(`The tab switched to script ${meta.id} while script ${expectId} was being opened. Run the command again.`)
  if (!meta.imageUrls.length) throw new Error("The open script has no student images.")

  let reference = refreshReference ? null : (state.references.get(meta.key) ?? null)
  let referenceCached = reference !== null
  let referenceDrawn = false
  // Start downloading student pages in parallel with any reference screenshot capture.
  const downloadsPromise = Promise.all(meta.imageUrls.map((url) => download(url)))
  if (!reference) {
    const withRef = await ask(tabId, { type: "read-evaluation", includeReference: true })
    if (withRef.id !== meta.id) throw new Error(`The tab switched to script ${withRef.id} during the scrape. Run the command again.`)
    try {
      const photo = await photographReference(tabId, withRef)
      if (photo) {
        reference = photo.bytes
        referenceDrawn = photo.drawn
      }
      const text = await readQuestion(tabId)
      if (text) state.questionTexts.set(meta.key, text)
    } finally {
      await ask(tabId, { type: "hide-reference" })
    }
    if (!reference) throw new Error("Could not find the question and sample answer on the page.")
    // The photo takes a few seconds of scrolling: it is only kept if the page did not change under it.
    const after = await ask(tabId, { type: "read-evaluation", includeReference: false })
    if (after.id !== meta.id) throw new Error(`The tab switched to script ${after.id} during the scrape. Run the command again.`)
    state.references.set(meta.key, reference)
    referenceCached = false
  }
  const downloaded = await downloadsPromise

  const dir = `/run/${meta.id}`
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(`${dir}/reference.png`, reference)
  const questionText = state.questionTexts.get(meta.key)
  if (questionText) await fs.writeFile(`${dir}/question.json`, JSON.stringify(questionText))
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
      {
        id: meta.id,
        entry: meta.key,
        flow: meta.flow,
        maxMarks: meta.marksPerQuestion,
        startedAt: meta.evaluationStartTime,
        reference: `${dir}/reference.png`,
        pages,
        // For later decisions about speed: how long the scrape took and whether the question photo was reused.
        scrapedAt: new Date().toISOString(),
        scrapeMs: Date.now() - scrapeStarted,
        referenceCached,
        // Drawn by the page (the usual way) or, when that failed, screenshotted.
        referenceDrawn,
        referenceBytes: reference.length,
        pageBytes: downloaded.map((image) => image.bytes.length),
      },
      null,
      2,
    ),
  )
  state.open = { evaluation: meta, dir, tabId }
  return { evaluation: meta, dir, pages, elapsed, referenceCached }
}

/**
 * The script the tab shows must be the one running on the account. A page left
 * over after a release or a refused submit still looks open, but marks sent from
 * it are thrown away and the portal hands out a new script in its place.
 */
async function mustBeRunning(tabId: number) {
  const view = await observePortal(tabId)
  if (view.kind === "open") return view.shown
  if (view.kind === "login") throw new Error("The portal shows the login page. Ask the teacher to log in.")
  if (view.kind === "idle") throw new Error("No script is open in the Udvash tab. Use `grade <category #> <question>` to open one.")
  if (state.open && state.open.evaluation.id === view.shown?.id) state.open = null
  throw new Error(
    view.kind === "elsewhere"
      ? `${view.shown ? `The tab shows script ${view.shown.id}, but` : "The tab shows no script, and"} the account is running a script of ${await nameOf(view.running.key, tabId)}. Ask the teacher which to grade.`
      : `The tab shows script ${view.shown.id}, but it is no longer running on the account (it was let go or already submitted), so it cannot be graded. Tell the teacher to open a script, or \`navigate\` to one.`,
  )
}

/** How long `grade` waits for the tab to show the running script before it reloads the tab, and again after. */
const SETTLE_MS = 15_000
/** How long a tab that does not answer is waited for before the question is opened afresh. */
const SILENT_MS = 30_000
const POLL_MS = 1_000

/**
 * The script the tab shows and the account runs, once the tab has settled. Just after Submit & Next the
 * tab can still be loading the next script (the content script not answering yet, or a page in between),
 * which is no reason to stop a batch: wait for it. If the account then runs a script the tab does not
 * show while the tab is on a question's display page, load that page again once: with a script of that
 * question running, the portal shows that script, so this never opens another one. Anything else
 * fails as `mustBeRunning` explains.
 */
async function settledOpen(tabId: number): Promise<Evaluation> {
  const look = () => observePortal(tabId).catch(() => null)
  let view = await look()
  // Nothing running and nothing expected: no point waiting.
  if (view?.kind === "login" || (view?.kind === "idle" && !state.open)) return mustBeRunning(tabId)
  for (const reload of [false, true]) {
    if (reload) {
      // Load the display page afresh with a plain GET (a reload could resend the submit form).
      const expected = view?.kind === "elsewhere" && state.open && sameQuestion(view.running.key, state.open.evaluation.key)
      const url = expected ? ((await browser.tabs.get(tabId).catch(() => null))?.url ?? "") : ""
      if (!/\/ExamSaqQuestionDisplay\b/i.test(url)) break
      await goTo(tabId, url, SETTLE_MS).catch(() => {})
    }
    const deadline = Date.now() + SETTLE_MS
    while (view?.kind !== "open" && view?.kind !== "login" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS))
      view = await look()
    }
    if (view?.kind === "open") return view.shown
  }
  return mustBeRunning(tabId)
}

/** `state.open` must still be what the tab shows and what the account runs; if not, it is forgotten and the command stops. */
async function confirmOpen(open: OpenScript) {
  const view = await observePortal(open.tabId)
  if (view.kind === "open" && view.shown.id === open.evaluation.id) return
  if (state.open === open) state.open = null
  const now =
    view.kind === "login"
      ? "the portal shows the login page"
      : view.kind === "idle"
        ? "the tab shows no script"
        : view.kind === "stale"
          ? `the tab shows script ${view.shown.id}, which is not running on the account`
          : view.kind === "elsewhere"
            ? `a script of ${await nameOf(view.running.key, open.tabId)} is running${view.shown ? `, and the tab shows script ${view.shown.id}` : ""}`
            : `the tab shows script ${view.shown.id}`
  throw new Error(`Script ${open.evaluation.id} is no longer open: ${now}. Nothing was done. Tell the teacher.`)
}

/** Whether `state.open` is still what the tab shows and the account runs, as `confirmOpen` checks, without stopping. */
const isOpen = (open: OpenScript) => confirmOpen(open).then(
  () => true,
  () => false,
)

/** Drops the open script and everything still running or queued for it. */
function forget() {
  // A batch that let a handed-back script go carries on: only that script's own jobs stop.
  cancelJobs(BATCH_KEY)
  forgetDriverMessages()
  state.open = null
}

/** `status`: the portal as it is now, so the driver never works from an old picture of it. */
export const statusCommand = guarded("status", async () => {
  const tab = await portalTab()
  const view = await observePortal(tab.id)
  const line =
    view.kind === "login"
      ? "The portal shows the login page: the teacher must log in."
      : view.kind === "idle"
        ? `No script is open in the tab, and none is running on the account. Tab: ${view.url}`
        : view.kind === "stale"
          ? `The tab shows script ${view.shown.id}, but it is NOT running on the account (it was let go or already submitted): it cannot be graded.`
          : view.kind === "open"
            ? `Script ${view.shown.id} (${await nameOf(view.shown.key, tab.id)}) is open in the tab and running on the account: \`grade\` grades it; for more than one script, \`batch <n>\` grades and submits <n> in a row from it.`
            : `A script of ${await nameOf(view.running.key, tab.id)} is running on the account, but the tab ${view.shown ? `shows script ${view.shown.id}, a different one` : "is not showing it"}. Grading that question opens it again (the portal shows the running script); any other question is refused until it is finished or released.`
  return ok([line, ...(reviewWaiting() ? ["A review is waiting for the teacher in the portal tab."] : [])])
})

export const scrapeCommand = guarded("scrape", async (args, fs) => {
  const tab = await portalTab()
  const page = await ask(tab.id, { type: "page" })
  if (page.kind === "login") return fail("The portal shows the login page. Ask the teacher to log in.")
  if (page.kind !== "evaluation") return fail("No script is open in the Udvash tab. Use `navigate` to open one.")

  const refresh = args.includes("--refresh-ref")
  const shown = await mustBeRunning(tab.id)
  const { evaluation, dir, pages, elapsed, referenceCached } = await scrapeOpenTab(tab.id, fs, refresh, shown.id)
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
  if (categoryArg && !entryArg) return fail("Usage: `grade` (the script open in the tab) or `grade <category #> <question>`")
  const tab = await portalTab()
  let label: string
  let expectId: string | undefined
  if (!categoryArg) {
    // The script the teacher (or the portal's Submit & Next) has open in the tab.
    if (reviewWaiting()) return fail("A review is still waiting for the teacher in the portal tab. Wait for their decision.")
    const shown = await settledOpen(tab.id)
    label = `the open script, ${await nameOf(shown.key, tab.id)}`
    expectId = shown.id
  } else {
    const categoryIndex = Number(categoryArg)
    const category = pickCategory(state.categories ?? (await loadCategories(tab.id)), categoryArg)
    const opened = await openNext(tab.id, categoryIndex, category, entryArg!)
    if ("result" in opened) return opened.result
    label = `question ${opened.entry.label}`
    expectId = opened.evaluation.id
  }

  const { evaluation, dir } = await scrapeOpenTab(tab.id, fs, false, expectId)
  const max = evaluation.marksPerQuestion
  const saved = await savedSolution(fs, dir)
  if (saved) return ok([`Already solved script ${evaluation.id}: ${saved.result.marks}/${max}, confidence ${saved.result.confidence}.`, NEXT_SUBMIT])

  return outlast(
    `solve:${evaluation.id}:`,
    (signal) => runSolve({ open: { evaluation, dir, tabId: tab.id }, note: undefined, fs, signal }),
    () =>
      ok([
        `Opened & scraped script ${evaluation.id} (${label}); grading is still running (${activity.current() ?? "starting"}).`,
        "End your turn now. The result will arrive as a [tutomation] message; continue from it. Do not open another script meanwhile.",
      ]),
    (outcome) => stillOpen(evaluation.id) && tellDriver(lateText(`Grading script ${evaluation.id}`, outcome)),
  )
})

/** A late grading result is only worth telling while its script is still the open one. */
const stillOpen = (id: string) => state.open?.evaluation.id === id

export const releaseCommand = guarded("release", async () => {
  const tab = await portalTab()
  if (reviewWaiting()) return fail("A review is still waiting for the teacher in the portal tab; it must be decided (Skip lets the script go) before anything is released.")
  const result = await letGo(tab.id)
  if (!result.released) return fail(result.message)
  forget()
  return ok([result.message, "No script is running on this account now."])
})

export const skipCommand = guarded("skip", async (args) => {
  const reason = args.join(" ").trim()
  if (!reason) return fail('Give a reason: skip "<why this script is not graded>"')
  const open = state.open
  if (!open) return fail("No script is open to skip.")
  if (reviewWaiting()) return fail("A review is still waiting for the teacher in the portal tab; they can Skip it there.")
  const result = await letGo(open.tabId, open.evaluation.id)
  if (!result.released) return fail(result.message)
  forget()
  state.skipped.set(open.evaluation.id, reason)
  return ok([`Skipped script ${open.evaluation.id}: ${reason}`, "If the portal hands it back, move on to another question."])
})

/**
 * The script's kept solution, or null when there is none or it is stale: one solved under older rules
 * must not be submitted as it is. A blank script once had nothing drawn on it (now 00 and a comment);
 * a rejected answer once had 00 written on it (now only the strike and the comment).
 */
async function savedSolution(fs: Fs, dir: string) {
  if (!(await fs.exists(`${dir}/solution.json`))) return null
  const saved = JSON.parse(await fs.readFile(`${dir}/solution.json`)) as { result: Grade; pages?: { marks: { kind: string }[] }[] }
  const marks = saved.pages?.flatMap((p) => p.marks) ?? []
  const flags = saved.result.flags ?? []
  if (flags.includes("blank") && !marks.length) return null
  if (REJECTIONS.some((r) => flags.includes(r)) && marks.some((m) => m.kind === "score")) return null
  return saved
}

/** Below this the driver must stop and ask: the grade is a guess. */
const MIN_CONFIDENCE = 0.6

interface Grade {
  marks: number
  confidence: number
  flags: string[]
  summary: string
}

/** What makes a grade one the teacher must look at: yolo mode never submits these unseen. */
const problemsOf = (result: Grade, max: number) => [
  ...(result.marks < 0 || result.marks > max ? [`marks ${result.marks} are outside 0–${max}`] : []),
  ...(result.confidence < MIN_CONFIDENCE ? [`confidence ${result.confidence} is below ${MIN_CONFIDENCE}`] : []),
  // Flags only describe the script (blank, rejected, unreadable, partly uploaded): the grade stands on what
  // the pages show, so none stops a batch or holds back yolo.
]

/** What follows a clean grade: the review, which the driver must not mistake for sending the marks. */
const NEXT_SUBMIT = "Next: `submit`. It opens the teacher's review; nothing is sent unless they approve."

const mimeOf = (path: string) => (path.endsWith(".png") ? "image/png" : "image/jpeg")

export const solveCommand = guarded("solve", async (args, fs) => {
  const noteAt = args.indexOf("--note")
  const note = noteAt >= 0 ? args.slice(noteAt + 1).join(" ").trim() : undefined
  const open = state.open
  if (!open?.dir) return fail("Nothing to solve: open a script with `navigate`, then run `scrape`.")
  const dir = open.dir
  const max = open.evaluation.marksPerQuestion
  await confirmOpen(open)

  // Solutions are kept per script: a reopened script is not graded twice unless the teacher asks.
  const saved = note ? null : await savedSolution(fs, dir)
  if (saved) return ok([`Already solved: ${saved.result.marks}/${max}, confidence ${saved.result.confidence}.`, NEXT_SUBMIT])

  return outlast(
    `solve:${open.evaluation.id}:${note ?? ""}`,
    (signal) => runSolve({ open: { ...open, dir }, note, fs, signal }),
    () =>
      ok([
        `Grading script ${open.evaluation.id} is still running (${activity.current() ?? "starting"}).`,
        "End your turn now. The result will arrive as a [tutomation] message; continue from it. Do not open another script meanwhile.",
      ]),
    (outcome) => stillOpen(open.evaluation.id) && tellDriver(lateText(`Grading script ${open.evaluation.id}`, outcome)),
  )
})

/** One message for the driver from a job that finished after its command answered. */
function lateText(what: string, outcome: { result: Result } | { error: unknown }) {
  if ("error" in outcome) return `${what} failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
  const { stdout, stderr, exitCode } = outcome.result
  return exitCode === 0 ? stdout : `${what} failed: ${stderr || stdout}`
}

async function runSolve({ open, note, fs, signal }: { open: OpenScript & { dir: string }; note: string | undefined; fs: Fs; signal: AbortSignal }): Promise<Result> {
  const { dir } = open
  const max = open.evaluation.marksPerQuestion
  const script = JSON.parse(await fs.readFile(`${dir}/script.json`)) as { reference: string; pages: string[] }
  const reference = { bytes: await fs.readFileBuffer(script.reference), mimeType: mimeOf(script.reference) }
  const pages = await Promise.all(script.pages.map(async (path) => ({ path, bytes: await fs.readFileBuffer(path), mimeType: mimeOf(path) })))
  const kept = {
    id: open.evaluation.id,
    entry: open.evaluation.key,
    flow: open.evaluation.flow,
    maxMarks: max,
    reference: { name: basename(script.reference), bytes: reference.bytes },
    pages: pages.map((page) => ({ name: basename(page.path), bytes: page.bytes })),
  }
  const question = (await fs.exists(`${dir}/question.json`)) ? [{ name: "question.json", bytes: await fs.readFileBuffer(`${dir}/question.json`) }] : []
  // A failed solve still goes to the dataset (dev build), with its error and how far it got.
  const onFailure = ({ error, model, metrics, trace }: { error: string; model: string; metrics: SolveMetrics; trace: SolveOutput["trace"] }) => {
    const failed = JSON.stringify({ result: null, failed: true, error, note, model, metrics, solvedAt: new Date().toISOString() })
    void keepFailedRun({ ...kept, outputs: [{ name: "solution.json", bytes: new TextEncoder().encode(failed) }, ...traceFiles(trace), ...question] })
  }
  const output = await solveScript({ scriptId: open.evaluation.id, flow: open.evaluation.flow, maxMarks: max, reference, pages, note, signal, onFailure })
  const annotated: string[] = []
  for (const [i, bytes] of output.annotated.entries()) {
    const path = `${dir}/annotated-${i + 1}.jpg`
    await fs.writeFile(path, bytes)
    annotated.push(path)
  }
  const { result } = output
  const solution = JSON.stringify(
    { result, note, model: output.model, pages: output.pages, annotated, seconds: output.seconds, usage: output.usage, metrics: output.metrics, solvedAt: new Date().toISOString() },
    null,
    2,
  )
  await fs.writeFile(`${dir}/solution.json`, solution)
  // A copy outlives the side panel; the dev build also writes it to runs/ (dev/runs-server.ts).
  void keepRun({
    ...kept,
    outputs: [
      { name: "solution.json", bytes: new TextEncoder().encode(solution) },
      ...output.annotated.map((bytes, i) => ({ name: `annotated-${i + 1}.jpg`, bytes })),
      ...traceFiles(output.trace),
      ...question,
    ],
  })

  const problems = problemsOf(result, max)
  return ok([
    `Solved script ${open.evaluation.id} in ${output.seconds}s: ${result.marks}/${max}, confidence ${result.confidence}.`,
    // The solver's reasons are for the teacher's review, not the driver to retell; it sees them only when it has to stop.
    ...(problems.length ? [result.summary] : []),
    `Annotated pages: ${annotated.join(", ")}`,
    ...(problems.length
      ? [`STOP: ${problems.join("; ")}. Tell the teacher in one or two sentences and wait; if the script is unusable, \`skip\` it.`]
      : [NEXT_SUBMIT]),
  ])
}

/** The solve's trace as files: trace.json, and each image its requests refer to as trace-img-N. */
function traceFiles(trace: SolveOutput["trace"]) {
  const ext = (mime: string) => (mime === "image/jpeg" ? "jpg" : mime.split("/")[1]!.replace(/\W/g, "").slice(0, 5))
  const images = trace.images.map((image, i) => ({ sha256: image.sha256, mime: image.mime, file: `trace-img-${i + 1}.${ext(image.mime)}`, bytes: image.bytes }))
  const json = JSON.stringify({ exchanges: trace.exchanges, steps: trace.steps, images: images.map((i) => ({ sha256: i.sha256, mime: i.mime, file: i.file })) })
  return [{ name: "trace.json", bytes: new TextEncoder().encode(json) }, ...images.map((image) => ({ name: image.file, bytes: image.bytes }))]
}

const dataUrl = (bytes: Uint8Array, mimeType: string) => `data:${mimeType};base64,${toBase64(bytes)}`

interface Solution {
  result: Grade
  annotated: string[]
  seconds: number
  model?: string
  metrics?: SolveMetrics
  /** The teacher's note when this is a re-solve they asked for. */
  note?: string
}

/** Exactly what the teacher reviews and what is then submitted: read once, so a later re-solve cannot change it. */
interface Payload {
  marks: number
  pages: { bytes: Uint8Array; url: string }[]
}

/**
 * Asks the teacher to review the grade in the portal tab (or, in yolo mode,
 * approves a clean grade without asking), then submits approved marks.
 */
export const submitCommand = guarded("submit", async (_args, fs) => {
  const open = state.open
  if (!open?.dir || !(await savedSolution(fs, open.dir))) return fail("Nothing to submit: run `solve` on the open script first.")
  if (state.sent.has(open.evaluation.id)) return fail(`Script ${open.evaluation.id} was already sent to the portal; it is never sent twice. Tell the teacher.`)
  await confirmOpen(open)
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

async function runSubmit({ open, fs, signal, via = "driver" }: { open: OpenScript & { dir: string }; fs: Fs; signal: AbortSignal; via?: "batch" | "driver" }): Promise<Result> {
  const { dir, evaluation } = open
  const solution = JSON.parse(await fs.readFile(`${dir}/solution.json`)) as Solution
  const script = JSON.parse(await fs.readFile(`${dir}/script.json`)) as { reference: string; scrapeMs?: number }
  const reviewStarted = Date.now()
  const max = evaluation.marksPerQuestion

  if (solution.annotated.length !== evaluation.imageUrls.length) {
    return ok([`STOP: script ${evaluation.id} has ${evaluation.imageUrls.length} page(s) but ${solution.annotated.length} annotated page(s). Tell the teacher; do not submit.`])
  }
  const payload: Payload = {
    marks: solution.result.marks,
    pages: await Promise.all(solution.annotated.map(async (path, i) => ({ bytes: await fs.readFileBuffer(path), url: evaluation.imageUrls[i]! }))),
  }
  // Yolo mode approves clean grades only, and never one the teacher sent back to be graded again.
  const auto = (await yoloMode()) && problemsOf(solution.result, max).length === 0 && !solution.note
  const decision: Decision = auto
    ? { action: "approve" }
    : await requestApproval(
        {
          scriptId: evaluation.id,
          label: evaluation.key,
          maxMarks: max,
          marks: solution.result.marks,
          confidence: solution.result.confidence,
          flags: solution.result.flags,
          summary: solution.result.summary,
          reference: dataUrl(await fs.readFileBuffer(script.reference), mimeOf(script.reference)),
          pages: payload.pages.map((page) => dataUrl(page.bytes, "image/jpeg")),
        },
        open.tabId,
        signal,
      )
  const reviewMs = Date.now() - reviewStarted
  const totals = solution.metrics?.totals
  const logged = {
    model: solution.model,
    zoomOffered: solution.metrics?.zoomOffered,
    tokens: totals && { input: totals.input, cacheRead: totals.cacheRead, output: totals.output, reasoning: totals.reasoning },
    modelCalls: solution.metrics?.calls.length,
    scrapeMs: script.scrapeMs ?? null,
    solveMs: solution.metrics?.totalMs ?? null,
    reviewMs: auto ? 0 : reviewMs,
    via,
    at: new Date().toISOString(),
    scriptId: evaluation.id,
    entry: evaluation.key,
    maxMarks: max,
    solverMarks: solution.result.marks,
    decision: decision.action,
    confidence: solution.result.confidence,
    flags: solution.result.flags,
    solveSeconds: solution.seconds,
    auto,
    secondsOpen: secondsSince(evaluation.evaluationStartTime),
  }

  if (decision.action === "approve") {
    const sending = Date.now()
    const { submitted, result } = await submitToPortal(open, payload, auto)
    const cycleMs = lastSubmitAt === null ? null : Date.now() - lastSubmitAt
    if (submitted) {
      lastSubmitAt = Date.now()
      // The in-memory workspace holds 1 GB: a sent script's files go (its copies were kept when it was solved).
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    // The record waits for nothing: the next script can start while it is saved.
    void appendLog({ ...logged, submitted, submitMs: Date.now() - sending, cycleMs }).catch(() => {})
    return result
  }
  await appendLog({ ...logged, submitted: false })
  if (decision.action === "resolve") {
    return ok([
      "The teacher wants this script graded again.",
      'Next: ask the teacher what was wrong, wait for their answer, then run `solve --note "<what they said>"`.',
    ])
  }
  const released = await letGo(open.tabId, evaluation.id)
  state.skipped.set(evaluation.id, "skipped by the teacher")
  if (state.open?.evaluation.id === evaluation.id) state.open = null
  return ok([`The teacher skipped script ${evaluation.id}.`, released.released ? "It was let go; move on." : `STOP: ${released.message} Tell the teacher.`])
}

/** When the portal last confirmed a submit this session (a batch's start resets it): each script's whole cost is the gap. */
let lastSubmitAt: number | null = null

/** Width and height from a JPEG's frame header, or nothing if it has none. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } | Record<string, never> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return {}
  for (let i = 2; i + 8 < bytes.length; ) {
    if (bytes[i] !== 0xff) return {}
    const marker = bytes[i + 1]!
    if (marker === 0xff) {
      i++
      continue
    }
    // Start-of-frame markers, except DHT, JPG and DAC which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[i + 5]! << 8) | bytes[i + 6]!, width: (bytes[i + 7]! << 8) | bytes[i + 8]! }
    }
    i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!)
  }
  return {}
}

/**
 * Sends approved marks and the annotated pages through the portal's own
 * evaluation form ("Submit & Next") and reads the portal's answer. On success
 * the portal has already opened the next script of the same question, which
 * is then running on the account: the result says how to go on or let it go.
 */
async function submitToPortal(open: OpenScript & { dir: string }, payload: Payload, auto: boolean): Promise<{ submitted: boolean; result: Result }> {
  const { evaluation } = open
  const { marks } = payload
  const max = evaluation.marksPerQuestion
  const tab = { id: open.tabId }
  // The review can take minutes: the script may have been let go, submitted elsewhere or replaced meanwhile.
  if (!(await isOpen(open))) return { submitted: false, result: await carryOn(open, `script ${evaluation.id} was no longer open when its marks were about to be sent`, false) }

  const pages = payload.pages.map(({ bytes, url }) => ({ dataUrl: dataUrl(bytes, "image/jpeg"), url, ...jpegSize(bytes) }))
  let said: string
  // The early portal scrape: the next script, read before its page finished loading (null: it waited).
  let early: Evaluation | null = null
  try {
    if (await earlyPortalScrape()) {
      // Counted as sent before asking: a reply lost to the page leaving still never lets it be sent again.
      state.sent.add(evaluation.id)
      ;({ said, next: early } = await whileNavigatingEarly(tab.id, evaluation, () => ask(tab.id, { type: "submit", scriptId: evaluation.id, marks, pages, early: true })))
    } else {
      // Once the page accepted the marks the form is on its way: from then on it counts as sent.
      const url = await whileNavigating(tab.id, () => ask(tab.id, { type: "submit", scriptId: evaluation.id, marks, pages }).then(() => void state.sent.add(evaluation.id)))
      said = portalSaid(url)
    }
  } catch (error) {
    return { submitted: false, result: await carryOn(open, `submitting script ${evaluation.id} failed: ${error instanceof Error ? error.message : String(error)}`) }
  }
  // Seen: "No running script found. Displaying new script.", the portal having put a different script in the tab.
  // The question's last script lands on the list saying the question is done: that is its confirmation.
  if (!/success/i.test(said) && !QUESTION_DONE.test(said)) return { submitted: false, result: await carryOn(open, `the portal did not confirm that script ${evaluation.id} was saved${said ? ` (it said: "${said}")` : ""}`) }

  state.submitted++
  const lines = [`SUBMITTED script ${evaluation.id}: ${marks}/${max}${auto ? " (yolo mode, no review)" : ""}. The portal confirmed it. Submitted this session: ${state.submitted}.`]
  const now = early ? null : await ask(tab.id, { type: "page" })
  const next = early ?? (now?.kind === "evaluation" ? await ask(tab.id, { type: "read-evaluation", includeReference: false }) : null)
  if (!next || next.id === evaluation.id) {
    state.open = null
    const running = await ask(tab.id, { type: "running" })
    if (running) return { submitted: true, result: ok([...lines, `STOP: the tab shows no new script, but one of question ${running.key} is running on the account. Tell the teacher.`]) }
    return { submitted: true, result: ok([...lines, "No script is open now: this question has nothing more pending.", "Next: another question, or stop."]) }
  }
  // "Submit & Next": the portal opened (and locked) the next script of this question.
  state.open = { evaluation: next, tabId: tab.id }
  if (state.skipped.has(next.id)) {
    const released = await letGo(tab.id, next.id)
    state.open = null
    return {
      submitted: true,
      result: ok([...lines, `The portal opened script ${next.id} next, which was skipped earlier; ${released.released ? "it was let go again" : `letting it go failed: ${released.message}`}.`, "Next: grade a different question, or stop."]),
    }
  }
  return {
    submitted: true,
    result: ok([
      ...lines,
      `The portal has already opened the next script of this question (${next.id}); it is running on the account now.`,
      "Next: if the teacher asked for more scripts, `batch <the rest>` grades and submits them in a row (not `grade` and `submit` one by one); for just this one, `grade`. If the teacher's request is done, stop and leave it open for them (do not `release` it).",
    ]),
  }
}

/**
 * A script that cannot be finished is passed over, never a reason to stop: if it is no longer open on its
 * question, its submit went through or someone else has it. One whose submit the portal did not confirm
 * (`sent`) is never sent again and is listed for the teacher; one it let go before its marks were sent
 * simply went back to the queue. A script still open and running after the submit was not saved: it is
 * let go, so it goes back to the queue for later, and remembered as skipped. The work goes on from
 * whatever the portal holds now; only the login page, a tab that does not answer, or a script of another
 * question running stops it.
 */
async function carryOn(open: OpenScript, why: string, sent = true): Promise<Result> {
  const { evaluation, tabId } = open
  const stopping = (more: string) => ok([`STOP: ${why}. ${more}${sent ? " Do not submit it again." : ""} Tell the teacher in one or two sentences and wait.`])
  if (sent && !state.unconfirmed.includes(evaluation.id)) state.unconfirmed.push(evaluation.id)
  const question = await nameOf(evaluation.key, tabId)
  // A tab between pages, or one Chrome discarded while hidden, answers again soon or once loaded afresh.
  let view = await observePortal(tabId).catch(() => null)
  for (const until = Date.now() + SILENT_MS; !view && Date.now() < until; ) {
    await new Promise((r) => setTimeout(r, POLL_MS))
    view = await observePortal(tabId).catch(() => null)
  }
  if (view?.kind === "login") return stopping("The portal shows the login page.")
  const note = sent
    ? `NOT CONFIRMED: ${why}. It is never submitted again; it is listed for the teacher (${state.unconfirmed.length} so far: ${state.unconfirmed.join(", ")}). Carry on and name these scripts in your final report.`
    : `PASSED OVER: ${why}. Nothing was sent: it was submitted already or someone else has it. Carry on.`
  if (!view) {
    // Opening the question again loads the tab afresh: the portal shows a script of it still running, never a second one.
    if (sent) state.skipped.set(evaluation.id, "its submit was not confirmed")
    state.open = null
    return ok([note, `The tab did not answer for ${SILENT_MS / 1000}s; it is loaded afresh. Next: the same question again, ${question}.`])
  }
  if (view.kind === "open" && view.shown.id !== evaluation.id) {
    state.open = { evaluation: view.shown, tabId }
    return ok([note, `The portal now shows script ${view.shown.id}, which holds the account. Next: \`grade\` grades it.`])
  }
  if (view.kind === "open") {
    if (!sent) {
      state.open = { evaluation: view.shown, tabId }
      return ok([note, `It is open and running again. Next: \`grade\` grades it.`])
    }
    const released = await letGo(tabId, evaluation.id)
    if (!released.released) return stopping(released.message)
    state.skipped.set(evaluation.id, "its submit was not confirmed")
    state.open = null
    return ok([note, `It was still open and running, so it was let go back to the queue. Next: the same question again, ${question}.`])
  }
  // Nothing of this question is open in the tab any more (a script of it may still run on the account,
  // which opening the question shows again): open the question afresh. A tab still on this script, with
  // a script of its question running that the portal will not name, may be this one: that stops.
  if (view.kind !== "elsewhere" || (sameQuestion(view.running.key, evaluation.key) && view.shown?.id !== evaluation.id)) {
    state.open = null
    return ok([note, `No script of this question is open in the tab now. Next: the same question again, ${question}.`])
  }
  return stopping(`A script of ${await nameOf(view.running.key, tabId)} is running that the tab does not show.`)
}

/**
 * `batch <n> [<category #> <question>]`: grades and submits up to `n` scripts of one question in a loop,
 * with no model turn between them: the same steps as `grade` then `submit`, run by the extension. The
 * driver is only needed when the loop ends, which it does at the count, when the question runs out, and
 * at anything `grade` or `submit` would have stopped on (a STOP, the teacher's Re-solve or Skip, a
 * script the portal did not confirm outside yolo mode, an error). It ends with one report.
 */
export const batchCommand = guarded("batch", async (args, fs) => {
  if (args[0] === "stop") {
    if (!batch.running) return ok(["No batch is running."])
    batch.stopAsked = true
    return ok(["The batch stops after the script it is on. Its report will arrive as a [tutomation] message: end your turn now."])
  }
  const [countArg, categoryArg, entryArg] = args
  const count = Number(countArg)
  if (!Number.isInteger(count) || count < 1 || (categoryArg && !entryArg)) {
    return fail("Usage: `batch <n>` (starting from the script open in the tab) or `batch <n> <category #> <question>`; `batch stop` stops a running batch.")
  }
  if (reviewWaiting()) return fail("A review is still waiting for the teacher in the portal tab. Wait for their decision.")
  return outlast(
    BATCH_KEY,
    (signal) => runBatch({ count, categoryArg, entryArg, fs, signal }),
    () =>
      ok([
        `Batch running: ${batch.submitted}/${batch.target} submitted so far (${activity.current() ?? "starting"}).`,
        "End your turn now. Its report will arrive as a [tutomation] message when it ends. If the teacher asks for anything meanwhile, run `batch stop` first.",
      ]),
    (outcome) => tellDriver(lateText("The batch", outcome)),
  )
})

/** How a batch's marks read in its report: "0 ×3, 1.5 ×2". */
const tally = (marks: number[]) =>
  [...new Set(marks)]
    .sort((a, b) => a - b)
    .map((m) => `${m} ×${marks.filter((x) => x === m).length}`)
    .join(", ")

/** How long a batch waits to read one script from the tab, the question's photo included, before it stops. */
const SCRAPE_MS = 3 * 60_000

/** Scripts in a row a batch passes over before it stops: past that, something keeps taking them away. */
const MAX_IN_A_ROW = 5

async function runBatch({ count, categoryArg, entryArg, fs, signal }: { count: number; categoryArg?: string; entryArg?: string; fs: Fs; signal: AbortSignal }): Promise<Result> {
  Object.assign(batch, { running: true, stopAsked: false, submitted: 0, target: count })
  const started = Date.now()
  lastSubmitAt = started
  const marks: number[] = []
  // Time spent waiting out the ChatGPT plan's usage limit, in all.
  const waited = { ms: 0, times: 0, retries: 0 }
  const unconfirmedBefore = state.unconfirmed.length
  let question = ""
  // Why the loop ended, in the words `grade` or `submit` would have used.
  let ending: string[] = []
  // Scripts gone from the question before their marks were sent, and how many in a row: a portal that
  // takes every script away is not one to keep reopening.
  const passedOver: string[] = []
  let inARow = 0
  // The question to open afresh after a script was passed over and the tab holds nothing of it.
  let reopen: { index: string; id: string } | null = categoryArg ? { index: categoryArg, id: entryArg! } : null
  try {
    const tab = await portalTab()
    // Chrome may discard a tab hidden for long (the screen off all night): the batch's tab stays.
    await Promise.resolve()
      .then(() => browser.tabs.update(tab.id, { autoDiscardable: false }))
      .catch(() => {})
    for (let first = true, again = false; ; first = false) {
      if (batch.submitted >= count) {
        ending = ["The count is reached. The portal has opened the next script: leave it open for the teacher."]
        break
      }
      if (batch.stopAsked) {
        ending = ["Stopped as asked, between scripts."]
        break
      }
      signal.throwIfAborted()
      activity.set(`batch: ${batch.submitted}/${count} submitted`)
      let expectId: string
      if ((first && categoryArg) || (again && reopen)) {
        const category = pickCategory(state.categories ?? (await loadCategories(tab.id)), reopen!.index)
        const opened = await openNext(tab.id, Number(reopen!.index), category, reopen!.id)
        if ("result" in opened) {
          ending = [opened.result.stdout.trim() || opened.result.stderr.trim()]
          break
        }
        expectId = opened.evaluation.id
      } else if (!first && state.open) {
        // Submit & Next just read this script from the loaded tab, and the submit before it checked the lock.
        expectId = state.open.evaluation.id
      } else {
        expectId = (await settledOpen(tab.id)).id
      }
      // Never all night on one read: the portal lets a script go that sits open too long.
      const { evaluation, dir } = await within(
        SCRAPE_MS,
        `Reading script ${expectId} from the tab`,
        scrapeOpenTab(tab.id, fs, false, expectId).catch(async () =>
          // The tab was not ready after all: wait for it, as a fresh start would.
          scrapeOpenTab(tab.id, fs, false, (await settledOpen(tab.id)).id),
        ),
      )
      question ||= await nameOf(evaluation.key, tab.id)
      if (!reopen) {
        const at = whereIs(evaluation.key)
        if (at) reopen = { index: String(at.index), id: at.id }
      }
      const open = { evaluation, dir, tabId: tab.id }
      if (!(await savedSolution(fs, dir))) {
        const solved = await solveThroughFailures(() => runSolve({ open, note: undefined, fs, signal }), { signal, stopAsked: () => batch.stopAsked, waited })
        if (solved === "stopped") {
          ending = [`Stopped as asked while waiting to solve again. Script ${evaluation.id} is still open, not graded: \`grade\` grades it.`]
          break
        }
        if (solved.exitCode !== 0 || /\bSTOP:/.test(solved.stdout)) {
          ending = [(solved.stdout + solved.stderr).trim()]
          break
        }
      }
      if (batch.stopAsked) {
        ending = [`Stopped as asked. Script ${evaluation.id} is graded and still open: \`submit\` sends it, or leave it for the teacher.`]
        break
      }
      const before = state.submitted
      // Read before the submit: a sent script's files are deleted.
      const given = (JSON.parse(await fs.readFile(`${dir}/solution.json`)) as Solution).result.marks
      // A review is the teacher's time: only ask for one on a script the account still runs. In yolo mode
      // the submit itself checks that, a moment later.
      const result = state.sent.has(evaluation.id)
        ? await carryOn(open, `script ${evaluation.id} was already sent to the portal once, and is never sent twice`)
        : !(await yoloMode()) && !(await isOpen(open))
          ? await carryOn(open, `script ${evaluation.id} was no longer open after grading, before its review`, false)
          : await runSubmit({ open, fs, signal, via: "batch" })
      if (state.submitted > before) {
        // Passed over once (the tab went silent), then sent after all: not passed over.
        if (passedOver.includes(evaluation.id)) passedOver.splice(passedOver.indexOf(evaluation.id), 1)
        batch.submitted++
        marks.push(given)
        inARow = 0
      }
      if (/^PASSED OVER:/m.test(result.stdout)) passedOver.push(evaluation.id)
      // Go on to the next script of the same question, which Submit & Next opened and the account now runs,
      // or, after a script was passed over or skipped and the tab holds nothing, open the question again.
      const next = state.open
      const stopped = /\bSTOP:/.test(result.stdout)
      // The same script open and running again, nothing of it sent (a check the network dropped): it is graded already, send it.
      const sameAgain = next !== null && next.evaluation.id === evaluation.id && !state.sent.has(evaluation.id)
      const goOn = !stopped && next !== null && (next.evaluation.id !== evaluation.id || sameAgain) && sameQuestion(next.evaluation.key, evaluation.key)
      const lost = /^(PASSED OVER|NOT CONFIRMED):|^The teacher skipped script/m.test(result.stdout)
      again = !stopped && !goOn && next === null && lost && reopen !== null
      if ((again || (goOn && sameAgain)) && ++inARow > MAX_IN_A_ROW) {
        ending = [`STOP: ${MAX_IN_A_ROW} scripts in a row were gone before their marks could be sent. Tell the teacher in one or two sentences and wait.`]
        break
      }
      if (!goOn && !again) {
        // The SUBMITTED line is in the tally already; the rest says what the portal holds now and what next.
        ending = result.stdout
          .trim()
          .split("\n")
          .filter((line) => !line.startsWith("SUBMITTED script"))
        break
      }
    }
  } catch (error) {
    ending = [`STOP: ${error instanceof Error ? error.message : String(error)}`, "Run `status` to see where the portal stands."]
  } finally {
    batch.running = false
    activity.set(null)
  }
  const seconds = Math.round((Date.now() - started) / 1000)
  const took = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)} min ${seconds % 60}s`
  const unconfirmed = state.unconfirmed.slice(unconfirmedBefore)
  return ok([
    `BATCH ENDED: ${batch.submitted} of ${count} submitted${question ? ` (${question})` : ""} in ${took}${batch.submitted ? `, ${Math.round(seconds / batch.submitted)}s per script` : ""}. Submitted this session: ${state.submitted}.`,
    ...(marks.length ? [`Marks given: ${tally(marks)}.`] : []),
    ...(waited.times ? [`Waited ${Math.round(waited.ms / 60_000)} min for ChatGPT (its usage limit or overloaded servers, ${waited.times} time(s)).`] : []),
    ...(waited.retries ? [`Solved again after a failed solve ${waited.retries} time(s).`] : []),
    ...(unconfirmed.length ? [`NOT CONFIRMED (never sent again; name these in your report): ${unconfirmed.join(", ")}.`] : []),
    ...(passedOver.length ? [`Passed over (gone from the question before their marks were sent; nothing sent): ${passedOver.join(", ")}.`] : []),
    ...ending,
  ])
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
