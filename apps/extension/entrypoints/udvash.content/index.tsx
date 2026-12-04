import "@/assets/approval.css"

import { createRoot, type Root } from "react-dom/client"
import type { ContentScriptContext } from "wxt/utils/content-script-context"
import type { ShadowRootContentScriptUi } from "wxt/utils/content-script-ui/shadow-root"

import { ApprovalDialog } from "@/components/ApprovalDialog"
import { fetchDataUrl, type FetchDataUrlMessage } from "@/lib/data-url"
import { drawReference } from "@/lib/draw-reference"
import { hasUnseenMath, type TypesetUnseenMathMessage } from "@/lib/unseen-math"
import {
  entryKey,
  listRefusal,
  sameScript,
  type Approval,
  type Category,
  type DecisionMessage,
  type Entry,
  type Evaluation,
  type Flow,
  type PageKind,
  type Rect,
  type Replies,
  type Reply,
  type Request,
  type Running,
  type SubmitPage,
  type Viewport,
} from "@/lib/messages"
import { readQuestionText } from "@/lib/question-text"

/**
 * Runs in the teacher's Udvash tab, with their session. Reads pages and makes
 * the portal's own same-origin calls for the side panel. Submits marks only
 * when the side panel asks, after the teacher (or yolo mode) approved them.
 */
export default defineContentScript({
  matches: ["https://teacher.udvash-unmesh.com/*"],
  // The approval dialog's styles go into its shadow root, not the portal page.
  cssInjectionMode: "ui",
  main(ctx) {
    // When this page's script started: the floor of an early submit's wait counts from here.
    openedAt = performance.now()
    browser.runtime.onMessage.addListener((message: Request, _sender, respond) => {
      handle(message, ctx).then(
        (value) => respond({ ok: true, value } satisfies Reply<typeof message.type>),
        (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      )
      return true
    })
  },
})

async function handle(message: Request, ctx: ContentScriptContext): Promise<Replies[Request["type"]]> {
  switch (message.type) {
    case "page":
      return { kind: pageKind(), url: location.href }
    case "categories":
      return categories()
    case "entries":
      return entries(message.href)
    case "running":
      return running()
    case "release":
      return release()
    case "read-evaluation":
      return readEvaluation(message.includeReference ?? true)
    case "hide-reference":
      hideReference()
      return null
    case "draw-reference":
      return drawShownReference()
    case "read-question":
      return readQuestion()
    case "viewport":
      return viewport()
    case "scroll-to":
      scrollTo({ left: scrollX, top: message.y, behavior: "instant" })
      // Let the scroll paint before the side panel takes its screenshot.
      await frame()
      await frame()
      return viewport()
    case "show-approval":
      await showApproval(ctx, message.approval)
      return null
    case "close-approval":
      renderApproval(null, false)
      return null
    case "submit":
      await submitScript(message.scriptId, message.marks, message.pages, message.early === true)
      return null
    case "exit":
      exitScript(message.scriptId)
      return null
  }
}

// --- approval dialog -----------------------------------------------------------------------------

let approvalUi: ShadowRootContentScriptUi<{ root: Root; container: HTMLElement }> | null = null

async function showApproval(ctx: ContentScriptContext, approval: Approval) {
  approvalUi ??= await createShadowRootUi(ctx, {
    name: "tutomation-approval",
    position: "inline",
    anchor: "body",
    onMount: (container) => ({ root: createRoot(container), container }),
    onRemove: (mounted) => mounted?.root.unmount(),
  })
  if (!approvalUi.mounted) approvalUi.mount()
  renderApproval(approval, true)
}

/** Shows `approval` (or nothing). Closing the dialog keeps it pending; the side panel can reopen it. */
function renderApproval(approval: Approval | null, open: boolean) {
  const mounted = approvalUi?.mounted
  if (!mounted) return
  if (!approval) return mounted.root.render(null)
  mounted.root.render(
    <ApprovalDialog
      key={approval.scriptId}
      approval={approval}
      open={open}
      container={mounted.container}
      onOpenChange={(next) => renderApproval(approval, next)}
      onDecide={(decision) => {
        void browser.runtime.sendMessage({ type: "approval-decision", scriptId: approval.scriptId, decision } satisfies DecisionMessage)
        renderApproval(null, false)
      }}
    />,
  )
}

const isLoginPath = (path: string) => /\/Account\/Login/i.test(path)

function pageKind(): PageKind {
  if (isLoginPath(location.pathname) || document.querySelector("#Username")) return "login"
  if (document.querySelector("#ExamSaqQuestionDisplayForm, #ExamOnlineWrittenQuestionDisplayForm")) return "evaluation"
  return "other"
}

/** Fetches a portal page and parses it, without moving the teacher's tab. */
async function fetchPage(path: string) {
  return (await fetchPageAt(path)).doc
}

/** `fetchPage`, with where the request ended up after the portal's redirects. */
async function fetchPageAt(path: string) {
  const response = await fetch(path, { credentials: "include" })
  if (isLoginPath(new URL(response.url).pathname)) throw new Error("Logged out: the teacher must log in to the portal.")
  if (!response.ok) throw new Error(`The portal answered ${response.status} for ${path}.`)
  return { doc: new DOMParser().parseFromString(await response.text(), "text/html"), url: response.url }
}

const flowOf = (path: string): Flow => (/OnlineWritten/i.test(path) ? "online-written" : "saq")
const text = (el: Element | null | undefined) => (el as HTMLElement | null)?.textContent?.replace(/\s+/g, " ").trim() ?? ""

async function categories(): Promise<Category[]> {
  const doc = await fetchPage("/Teacher/ScriptEvaluation/Index")
  return [...doc.querySelectorAll("table tbody tr")].flatMap((row) => {
    const link = row.querySelector<HTMLAnchorElement>("a[href*='NewScriptEvaluationDetails']")
    const cells = [...row.querySelectorAll("td")].map(text)
    if (!link) return []
    const href = link.getAttribute("href")!
    return [{ course: cells[2] ?? "", examName: cells[3] ?? "", pending: Number(cells[4]) || 0, flow: flowOf(href), href }]
  })
}

async function entries(href: string): Promise<Entry[]> {
  if (!href.startsWith("/Teacher/")) throw new Error(`Not a portal page: ${href}`)
  const { doc, url } = await fetchPageAt(href)
  // Sent back to the index (seen live: a student's review request waiting): say why, not "no questions".
  const refused = listRefusal(href, url, [...doc.querySelectorAll(".alert, .validation-summary-errors")].map(text))
  if (refused) throw new Error(refused)
  return [...doc.querySelectorAll("table tbody tr")].flatMap((row) => {
    const button = row.querySelector(".btnStartEvaluation")
    if (!button) return []
    const params = {
      examId: button.getAttribute("data-examid") ?? "",
      courseId: button.getAttribute("data-courseid") ?? "",
      subjectId: button.getAttribute("data-subjectid") ?? "",
      uniqueSet: button.getAttribute("data-uniqueset") ?? "",
      uniqueSetQuestionSerial: button.getAttribute("data-uniquesetquestionserial") ?? "",
      questionVersion: button.getAttribute("data-questionversion") ?? "",
      pendingQuestion: button.getAttribute("data-pendingquestion") ?? "",
    }
    const cells = [...row.querySelectorAll("td")].map(text)
    // Columns: Serial, Program, Course, [Code] Exam & Subject, Version, Question, Pending, Action.
    return [{ key: entryKey(params), subject: cells[3] ?? "", version: cells[4] ?? "", label: cells[5] ?? "", pending: Number(cells[6]) || 0, params }]
  })
}

/** Waits between tries of a read-only call the network dropped ("Failed to fetch") or the server failed (5xx). */
const RETRY_MS = [2_000, 5_000, 10_000]

async function postPortal(path: string, readOnly = false) {
  const send = () => fetch(path, { method: "POST", credentials: "include", headers: { "x-requested-with": "XMLHttpRequest" } })
  let response = await send().catch((error: unknown) => error as Error)
  for (const wait of readOnly ? RETRY_MS : []) {
    if (response instanceof Response && response.status < 500) break
    await new Promise((r) => setTimeout(r, wait))
    response = await send().catch((error: unknown) => error as Error)
  }
  if (!(response instanceof Response)) throw response
  if (isLoginPath(new URL(response.url).pathname)) throw new Error("Logged out: the teacher must log in to the portal.")
  if (!response.ok) throw new Error(`The portal answered ${response.status} for ${path}.`)
  return (await response.json()) as { isSuccess: boolean; messasge?: string; runningDto?: Record<string, unknown> | null }
}

async function running(): Promise<Running | null> {
  const reply = await postPortal("/Teacher/SaqEvaluation/CheckForRunningSaqOnlineWrittenExamEvaluation", true)
  if (!reply.isSuccess) throw new Error(reply.messasge || "The running-script check failed.")
  const dto = reply.runningDto
  if (!dto) return null
  // Seen live (2026-11-29): the top level has ExamId, SubjectId, UniqueSet, UniqueSetSerial (the question),
  // Version and ExamsStudentMarksSaqId (or ...OnlineWrittenId); the course and student are only in the
  // nested detail object of the flow that is running. Anything missing stays blank and `sameQuestion` skips it.
  const detail = (dto.SaqExamEvaluationPendingDetailOnlinePortalDto ?? dto.OnlineWrittenExamEvaluationPendingDetailOnlinePortalDto ?? {}) as Record<string, unknown>
  const part = (...names: string[]) =>
    names.flatMap((n) => [dto[n], detail[n]]).find((v) => v !== null && v !== undefined && v !== "" && v !== 0) as string | number | undefined
  const text = (v: string | number | undefined) => (v === undefined ? undefined : String(v))
  // StudentScriptType is not the flow: a running SAQ script came back as 10 (the portal's list page treats 10 as a regular student's script).
  const onlineWritten = Boolean(dto.ExamsStudentMarksOnlineWrittenId) || (!dto.ExamsStudentMarksSaqId && Boolean(dto.OnlineWrittenExamEvaluationPendingDetailOnlinePortalDto))
  return {
    key: entryKey({
      examId: part("ExamId", "ExamsId"),
      courseId: part("CourseId"),
      subjectId: part("SubjectId"),
      uniqueSet: part("UniqueSet"),
      uniqueSetQuestionSerial: part("UniqueSetQuestionSerial", "UniqueSetSerial", "QuestionSerial"),
      questionVersion: part("QuestionVersion", "Version"),
    }),
    flow: onlineWritten ? "online-written" : "saq",
    studentId: text(part("StudentId")),
    scriptId: text(part(onlineWritten ? "ExamsStudentMarksOnlineWrittenId" : "ExamsStudentMarksSaqId")),
  }
}

/** The portal's own "switch without completing the existing script", then a fresh check. */
async function release() {
  const reply = await postPortal("/Teacher/SaqEvaluation/RemoveCurrentRunningOnlineWrittenExamEvaluation")
  const still = await running()
  return {
    released: !still,
    message: still ? `A script is still running (${still.key}).` : reply.isSuccess ? "Released." : reply.messasge || "Nothing was running.",
  }
}

/** What was changed to photograph the reference, so `hide-reference` can put it back. */
let shownReference: {
  button: HTMLElement | null
  clicked: boolean
  answer: HTMLElement | null
  display: string
  hidden: { el: HTMLElement; visibility: string }[]
  /** What `draw-reference` draws: the question header and the sample answer, and the region around them. */
  parts: Element[]
  rect: Rect
} | null = null

function hideReference() {
  if (!shownReference) return
  if (shownReference.clicked && shownReference.button && shownReference.answer && getComputedStyle(shownReference.answer).display !== "none") {
    shownReference.button.click()
  }
  if (shownReference.answer) shownReference.answer.style.display = shownReference.display
  for (const { el, visibility } of shownReference.hidden) el.style.visibility = visibility
  shownReference = null
}

const S3_IMAGE = /^https:\/\/ums-public-(saq|online-written)\.s3-ap-southeast-1\.amazonaws\.com\//

/** The script's page images, one element per distinct URL, in page order. */
function pageElements() {
  const seen = new Set<string>()
  return [...document.querySelectorAll<HTMLElement>("[data-url]")].filter((el) => {
    const url = el.dataset.url ?? ""
    if (!S3_IMAGE.test(url) || seen.has(url)) return false
    seen.add(url)
    return true
  })
}

function openForm(scriptId: string) {
  const form = document.querySelector<HTMLFormElement>("#ExamSaqQuestionDisplayForm")
  if (!form) throw new Error("This tab is not an open SAQ evaluation page.")
  const id = (form.elements.namedItem("Id") as HTMLInputElement | null)?.value
  if (id !== scriptId) throw new Error(`The tab shows script ${id}, not ${scriptId}.`)
  return form
}

/**
 * Does what the page's "Submit & Next" does once its checks pass: puts each
 * annotated page into that page's `AnnotationImage` field (the field's class
 * is the page's slider id), sets the marks, and submits the form natively.
 * The page's own button cannot be used: it insists on an annotation drawn in
 * its own editor. The form is submitted a moment after this answers, so the
 * side panel gets the reply before the tab navigates away.
 */
let openedAt = 0
/** The portal's own Submit gate is EvaluationTime seconds; an early submit never goes before 5 seconds. */
const MIN_GATE_MS = 5_000

async function submitScript(scriptId: string, marks: number, pages: SubmitPage[], early: boolean) {
  const form = openForm(scriptId)
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | null
  const max = Number(field("MarksPerQuestion")?.value)
  if (!Number.isFinite(marks) || marks < 0 || !(marks <= max)) throw new Error(`Marks ${marks} are outside 0–${max}.`)
  const elements = pageElements()
  if (elements.length !== pages.length) throw new Error(`The script has ${elements.length} page(s) but ${pages.length} annotated page(s) were given.`)
  // Each annotated page goes to the field of the image it was made from, whatever the page order.
  const inputs = pages.map((page) => {
    const el = elements.find((e) => e.dataset.url === page.url)
    if (!el?.id) throw new Error("An annotated page does not match any of the script's images; the page may have changed.")
    return form.querySelector<HTMLInputElement>(`input[name='AnnotationImage'].${CSS.escape(el.id)}`)
  })
  if (inputs.some((input) => !input) || new Set(inputs).size !== inputs.length) throw new Error("Could not find one field per page for the annotated images; the portal page may have changed.")
  // The page keeps Submit disabled for its first seconds (EvaluationTime).
  const button = document.querySelector<HTMLButtonElement>("#newSubmit")
  for (let i = 0; button?.disabled && i < 20; i++) await sleep(500)
  if (button?.disabled) throw new Error("The page's Submit button is still disabled.")
  // The wait can take seconds: the tab must still hold this script.
  if (openForm(scriptId) !== form) throw new Error("The page changed while waiting for its Submit button.")
  if (early) {
    // The page was read as soon as it answered, maybe before its own scripts started the countdown: keep the
    // gate's floor from when this script started, and wait for the button again in case the countdown began late.
    const gate = Math.max(MIN_GATE_MS, (Number(field("EvaluationTime")?.value) || 0) * 1_000)
    const wait = openedAt + gate - performance.now()
    if (wait > 0) await sleep(wait)
    for (let i = 0; button?.disabled && i < 20; i++) await sleep(500)
    if (button?.disabled) throw new Error("The page's Submit button is still disabled.")
    // Just before sending, the account must still run exactly this script: its question and student, both named.
    const [shown, live] = [await readEvaluation(false), await running()]
    if (shown.id !== scriptId || !shown.studentId || !live?.studentId || live.flow !== shown.flow || !sameScript(live, shown)) {
      throw new Error(`The account no longer runs script ${scriptId} (or the running check did not name its student); nothing was sent.`)
    }
    if (openForm(scriptId) !== form) throw new Error("The page changed while checking the running script.")
  }

  pages.forEach((page, i) => (inputs[i]!.value = page.dataUrl))
  // Only a one-page form has a single, unambiguous size field to correct (a turned page swaps them).
  const [only] = pages
  if (pages.length === 1 && only?.width && only.height) {
    field("ImageWidth")!.value = String(only.width)
    field("ImageHeight")!.value = String(only.height)
  }
  field("Marks")!.value = String(marks)
  field("FormSubmitText")!.value = "Submit & Next"
  for (const b of document.querySelectorAll<HTMLButtonElement>("#newSubmit, #questionEvaluationExitBtn")) b.disabled = true
  // Native submit: the page's jQuery submit handler (which cancels) does not run.
  setTimeout(() => HTMLFormElement.prototype.submit.call(form), 50)
}

/** The page's own Exit button: the script goes back to the queue and the account is free. */
function exitScript(scriptId: string) {
  openForm(scriptId)
  const button = document.querySelector<HTMLButtonElement>("#questionEvaluationExitBtn")
  if (!button) throw new Error("The page has no Exit button.")
  setTimeout(() => button.click(), 50)
}

async function readEvaluation(includeReference = true): Promise<Evaluation> {
  const form = document.querySelector<HTMLFormElement>("#ExamSaqQuestionDisplayForm, #ExamOnlineWrittenQuestionDisplayForm")
  if (!form) throw new Error("This tab is not an open evaluation page.")
  const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? ""
  const flow: Flow = form.id === "ExamOnlineWrittenQuestionDisplayForm" ? "online-written" : "saq"
  const imageUrls = pageElements().map((el) => el.dataset.url!)
  return {
    flow,
    key: entryKey({
      examId: field("ExamsId"),
      courseId: field("CourseId"),
      subjectId: field("SubjectId"),
      uniqueSet: field("UniqueSet"),
      uniqueSetQuestionSerial: field("QuestionSerial"),
      questionVersion: field("QuestionVersion"),
    }),
    id: field("Id"),
    studentId: field("StudentId"),
    marksPerQuestion: Number(field("MarksPerQuestion")),
    evaluationStartTime: field("EvaluationStartTime"),
    totalPendingCount: Number(field("TotalPendingCount")),
    imageUrls,
    referenceRect: includeReference ? await showReference() : null,
    redirectMsg: new URLSearchParams(location.search).get("redirectMsg"),
    visibility: document.visibilityState,
  }
}

/** The region around `parts`, in document pixels. */
function measureParts(parts: Element[]): Rect {
  const rects = parts.map((el) => el.getBoundingClientRect())
  const left = Math.min(...rects.map((r) => r.left))
  const top = Math.min(...rects.map((r) => r.top))
  const right = Math.max(...rects.map((r) => r.right))
  const bottom = Math.max(...rects.map((r) => r.bottom))
  return { x: left + scrollX, y: top + scrollY, width: right - left, height: bottom - top }
}

/**
 * Has the extension typeset the portal's formulas in `parts` that still wait to be seen (see
 * unseen-math.ts), and waits for the page to settle. The portal would only typeset them once they
 * are on screen, after the region was measured: the photo then missed its bottom, or, in a hidden
 * tab, had blank gaps where the formulas go.
 */
async function typesetUnseen(parts: Element[]) {
  if (!hasUnseenMath(parts)) return
  const settled = quiet(parts, 300, 3_000)
  const reply = (await browser.runtime.sendMessage({ type: "typeset-unseen-math" } satisfies TypesetUnseenMathMessage)) as { ok: true; value: number } | { ok: false; error: string } | undefined
  if (!reply?.ok) throw new Error(`The page's formulas could not be typeset for the photo: ${reply ? reply.error : "the extension did not answer"}.`)
  await settled
}

/** Draws the question and sample answer that `read-evaluation` showed. */
async function drawShownReference() {
  if (!shownReference) throw new Error("The question is not shown: read the evaluation with its reference first.")
  const { parts } = shownReference
  // `showReference` typeset them already; a formula the page added since is typeset here, and the region measured again.
  if (hasUnseenMath(parts)) {
    await typesetUnseen(parts)
    shownReference.rect = measureParts(parts)
  }
  return drawReference(parts, shownReference.rect, pageFetch)
}

/** A file for `draw-reference`: the portal's own with the teacher's session, another site's through the extension (the page's CORS rules would refuse it). */
async function pageFetch(url: string) {
  if (url.startsWith("data:")) return url
  const target = new URL(url, location.href)
  if (target.origin === location.origin) return fetchDataUrl(target.href, { credentials: "include" })
  const reply = (await browser.runtime.sendMessage({ type: "fetch-data-url", url: target.href } satisfies FetchDataUrlMessage)) as { ok: true; value: string } | { ok: false; error: string } | undefined
  if (!reply) throw new Error(`The extension did not fetch ${target.href}.`)
  if (!reply.ok) throw new Error(reply.error)
  return reply.value
}

/** The question and the sample answer (when shown) as HTML and Markdown; null when the page has no question. */
function readQuestion() {
  const answer = document.querySelector<HTMLElement>("#toggleCE")
  const question = document.querySelector(".questionResize") ?? document.querySelector("#SampleAns")?.closest("thead") ?? null
  if (!question) return null
  return readQuestionText(question, answer && getComputedStyle(answer).display !== "none" ? answer : null)
}

// Chrome draws no frames for a tab nobody can see (the screen off, the window minimised or covered), so
// waiting on one alone could last all night: half a second is as good as a frame for what waits on it.
const frame = () =>
  new Promise((r) => {
    const late = setTimeout(r, 500, null)
    requestAnimationFrame(() => {
      clearTimeout(late)
      r(null)
    })
  })

const viewport = (): Viewport => ({
  scrollX,
  scrollY,
  width: document.documentElement.clientWidth,
  height: document.documentElement.clientHeight,
})
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Waits until nothing in `targets` has changed for `ms`, or `cap` at most. For a hidden tab: it needs
 * no frames, and its timers are single ones, never a chain, which Chrome slows to one a minute in a
 * tab hidden for minutes.
 */
function quiet(targets: Node[], ms: number, cap: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      observer.disconnect()
      clearTimeout(timer)
      clearTimeout(limit)
      resolve()
    }
    const observer = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(done, ms)
    })
    for (const target of targets) observer.observe(target, { subtree: true, childList: true, attributes: true, characterData: true })
    let timer = setTimeout(done, ms)
    const limit = setTimeout(done, cap)
  })
}

/** `promise`, or nothing after `deadline`. */
const before = (deadline: Promise<unknown>, promise: Promise<unknown>) => Promise.race([promise, deadline])

/**
 * Shows the sample answer by clicking `#SampleAns` (so the portal's own handler
 * and MathJax typesetting run, instead of revealing empty hidden containers),
 * waits for images and layout to settle, hides overlapping chrome, and returns
 * the question + sample answer area in document pixels.
 */
async function showReference(): Promise<Rect | null> {
  const button = document.querySelector<HTMLElement>("#SampleAns")
  const header = button?.closest("thead") ?? button?.closest("table")
  const answer = document.querySelector<HTMLElement>("#toggleCE")
  if (!header) return null
  hideReference()
  // Chrome draws no frames for a hidden tab and slows its chained timers: it gets waits that need neither.
  const hidden = document.visibilityState === "hidden"
  // Made first, from the message's own task, so it is not a chained timer.
  const deadline = hidden ? sleep(8_000) : null
  let clicked = false
  const prevDisplay = answer?.style.display ?? ""
  if (answer && getComputedStyle(answer).display === "none") {
    const shown = hidden ? quiet([header, answer], 300, 2_000) : null
    button?.click()
    await (shown ?? frame())
    if (getComputedStyle(answer).display !== "none") {
      clicked = true
    } else {
      answer.style.display = "block"
    }
  }
  const parts: Element[] = answer ? [header, answer] : [header]
  shownReference = { button, clicked, answer, display: prevDisplay, hidden: [], parts, rect: { x: 0, y: 0, width: 0, height: 0 } }

  const imgsLoaded = () => parts.every((p) => [...p.querySelectorAll("img")].every((img) => img.complete))
  // Before anything is measured: the answer's formulas the portal keeps until they are seen change its height.
  // A failure here is not the photo's: it is still taken, and the drawing tries the formulas again.
  await typesetUnseen(parts).catch(() => {})
  const measure = () => measureParts(parts)
  let rect = measure()
  if (deadline) {
    // Hidden: settled = its images decoded, the fonts loaded and nothing changing (MathJax typesetting) for a moment.
    const images = parts.flatMap((p) => [...p.querySelectorAll("img")])
    // A lazy image out of view would never load in a tab nobody sees.
    for (const img of images) img.loading = "eager"
    await before(deadline, Promise.all([...images.map((img) => img.decode().catch(() => {})), document.fonts.ready]))
    await before(deadline, quiet(parts, 300, 3_000))
    rect = measure()
  } else {
    // Settled = images loaded and the same height twice in a row (up to 3 s).
    for (let stable = 0, tries = 0; stable < 2 && tries < 30; tries++) {
      await frame()
      await sleep(100)
      const next = measure()
      stable = imgsLoaded() && Math.abs(next.height - rect.height) < 1 ? stable + 1 : 0
      rect = next
    }
  }
  shownReference.rect = rect

  // Hide what could cover it: pinned elements (they move when the screenshot
  // grows the viewport) and anything else overlapping, except its own content.
  const inDocument = (r: DOMRect) => ({ x: r.left + scrollX, y: r.top + scrollY, right: r.right + scrollX, bottom: r.bottom + scrollY })
  for (const el of document.body.querySelectorAll<HTMLElement>("*")) {
    if (parts.some((p) => p.contains(el) || el.contains(p))) continue
    const style = getComputedStyle(el)
    if (style.visibility === "hidden" || style.display === "none") continue
    const pinned = style.position === "fixed" || style.position === "sticky"
    const r = inDocument(el.getBoundingClientRect())
    const overlaps = r.x < rect.x + rect.width && r.right > rect.x && r.y < rect.y + rect.height && r.bottom > rect.y && r.right > r.x && r.bottom > r.y
    if (!pinned && !overlaps) continue
    shownReference.hidden.push({ el, visibility: el.style.visibility })
    el.style.visibility = "hidden"
  }
  return rect
}
