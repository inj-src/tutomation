import "@/assets/approval.css"

import { createRoot, type Root } from "react-dom/client"
import type { ContentScriptContext } from "wxt/utils/content-script-context"
import type { ShadowRootContentScriptUi } from "wxt/utils/content-script-ui/shadow-root"

import { ApprovalDialog } from "@/components/ApprovalDialog"
import {
  entryKey,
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
  type Viewport,
} from "@/lib/messages"

/**
 * Runs in the teacher's Udvash tab, with their session. Reads pages and makes
 * the portal's own same-origin calls for the side panel. Never submits marks.
 */
export default defineContentScript({
  matches: ["https://teacher.udvash-unmesh.com/*"],
  // The approval dialog's styles go into its shadow root, not the portal page.
  cssInjectionMode: "ui",
  main(ctx) {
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
  const response = await fetch(path, { credentials: "include" })
  if (isLoginPath(new URL(response.url).pathname)) throw new Error("Logged out: the teacher must log in to the portal.")
  if (!response.ok) throw new Error(`The portal answered ${response.status} for ${path}.`)
  return new DOMParser().parseFromString(await response.text(), "text/html")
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
  const doc = await fetchPage(href)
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
    return [{ key: entryKey(params), subject: cells[3] ?? "", label: cells[5] ?? "", pending: Number(cells[6]) || 0, params }]
  })
}

async function postPortal(path: string) {
  const response = await fetch(path, { method: "POST", credentials: "include", headers: { "x-requested-with": "XMLHttpRequest" } })
  if (isLoginPath(new URL(response.url).pathname)) throw new Error("Logged out: the teacher must log in to the portal.")
  if (!response.ok) throw new Error(`The portal answered ${response.status} for ${path}.`)
  return (await response.json()) as { isSuccess: boolean; messasge?: string; runningDto?: Record<string, unknown> | null }
}

async function running(): Promise<Running | null> {
  const reply = await postPortal("/Teacher/SaqEvaluation/CheckForRunningSaqOnlineWrittenExamEvaluation")
  if (!reply.isSuccess) throw new Error(reply.messasge || "The running-script check failed.")
  const dto = reply.runningDto
  if (!dto) return null
  return {
    key: entryKey({
      examId: dto.ExamId as number,
      courseId: dto.CourseId as number,
      subjectId: dto.SubjectId as number,
      uniqueSet: dto.UniqueSet as number,
      uniqueSetQuestionSerial: dto.UniqueSetQuestionSerial as number,
      questionVersion: dto.QuestionVersion as number,
    }),
    flow: dto.StudentScriptType === 10 ? "online-written" : "saq",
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
let shownReference: { button: HTMLElement | null; clicked: boolean; answer: HTMLElement | null; display: string; hidden: { el: HTMLElement; visibility: string }[] } | null = null

function hideReference() {
  if (!shownReference) return
  if (shownReference.clicked && shownReference.button && shownReference.answer && getComputedStyle(shownReference.answer).display !== "none") {
    shownReference.button.click()
  }
  if (shownReference.answer) shownReference.answer.style.display = shownReference.display
  for (const { el, visibility } of shownReference.hidden) el.style.visibility = visibility
  shownReference = null
}

async function readEvaluation(includeReference = true): Promise<Evaluation> {
  const form = document.querySelector<HTMLFormElement>("#ExamSaqQuestionDisplayForm, #ExamOnlineWrittenQuestionDisplayForm")
  if (!form) throw new Error("This tab is not an open evaluation page.")
  const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? ""
  const flow: Flow = form.id === "ExamOnlineWrittenQuestionDisplayForm" ? "online-written" : "saq"
  const imageUrls = [...new Set([...document.querySelectorAll<HTMLElement>("[data-url]")].map((el) => el.dataset.url ?? ""))].filter((url) =>
    /^https:\/\/ums-public-(saq|online-written)\.s3-ap-southeast-1\.amazonaws\.com\//.test(url),
  )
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
  }
}

const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)))

const viewport = (): Viewport => ({
  scrollX,
  scrollY,
  width: document.documentElement.clientWidth,
  height: document.documentElement.clientHeight,
})
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
  let clicked = false
  const prevDisplay = answer?.style.display ?? ""
  if (answer && getComputedStyle(answer).display === "none") {
    button?.click()
    await frame()
    if (getComputedStyle(answer).display !== "none") {
      clicked = true
    } else {
      answer.style.display = "block"
    }
  }
  shownReference = { button, clicked, answer, display: prevDisplay, hidden: [] }

  const parts: Element[] = answer ? [header, answer] : [header]
  const imgsLoaded = () => parts.every((p) => [...p.querySelectorAll("img")].every((img) => img.complete))
  const measure = (): Rect => {
    const rects = parts.map((el) => el.getBoundingClientRect())
    const left = Math.min(...rects.map((r) => r.left))
    const top = Math.min(...rects.map((r) => r.top))
    const right = Math.max(...rects.map((r) => r.right))
    const bottom = Math.max(...rects.map((r) => r.bottom))
    return { x: left + scrollX, y: top + scrollY, width: right - left, height: bottom - top }
  }
  // Settled = images loaded and the same height twice in a row (up to 3 s).
  let rect = measure()
  for (let stable = 0, tries = 0; stable < 2 && tries < 30; tries++) {
    await frame()
    await sleep(100)
    const next = measure()
    stable = imgsLoaded() && Math.abs(next.height - rect.height) < 1 ? stable + 1 : 0
    rect = next
  }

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
