import type { QuestionText } from "./question-text"
/** Messages from the side panel to the content script on the Udvash tab, and their replies. */

export type Flow = "saq" | "online-written"

export interface Category {
  examName: string
  course: string
  pending: number
  flow: Flow
  /** Path of the category's details page. */
  href: string
}

/** One question of a category; `key` is the stable identity (without `pendingQuestion`). */
export interface Entry {
  key: string
  /** The exam's own question label, e.g. `U2-Q16`. */
  label: string
  /** The script language: `English` or `Bangla`. The same label can be listed once per version. */
  version: string
  subject: string
  pending: number
  params: Record<string, string>
}

export interface Running {
  key: string
  flow: Flow
  /** The running script's student, when the portal says: with the key it names one script (a student has one per question). */
  studentId?: string
  /** The running script's marks-row id (`ExamsStudentMarksSaqId`), for messages. */
  scriptId?: string
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** What an open evaluation page says about its script. */
export interface Evaluation {
  flow: Flow
  key: string
  id: string
  studentId: string
  marksPerQuestion: number
  evaluationStartTime: string
  totalPendingCount: number
  imageUrls: string[]
  /** Where the question and sample answer are, in document pixels, with the sample answer shown. */
  referenceRect: Rect | null
  redirectMsg: string | null
  /** Whether Chrome counts the tab as seen. A hidden tab is not drawn, so its question cannot be screenshotted. */
  visibility: DocumentVisibilityState
}

export type PageKind = "login" | "evaluation" | "other"

/** Where the page is scrolled to and how big the visible area is, in CSS pixels. */
export interface Viewport {
  scrollX: number
  scrollY: number
  width: number
  height: number
}

/** What the teacher reviews before a script is submitted. Images are data URLs. */
export interface Approval {
  scriptId: string
  label: string
  maxMarks: number
  /** The solver's marks. */
  marks: number
  confidence: number
  flags: string[]
  summary: string
  reference: string
  pages: string[]
}

/** One annotated page for `submit`, in the order of the script's page images. */
export interface SubmitPage {
  /** `data:image/jpeg;base64,…`, as the portal's own editor exports it. */
  dataUrl: string
  /** The student image this page was made from: it picks the page's field. */
  url: string
  /** Pixel size, when known; the portal pre-fills the original size. */
  width?: number
  height?: number
}

export type DecisionAction = "approve" | "resolve" | "skip"

/** The teacher's decision in the review dialog (yolo mode decides "approve" without asking). */
export interface Decision {
  action: DecisionAction
}

/** From the Udvash tab to the side panel when the teacher decides. */
export interface DecisionMessage {
  type: "approval-decision"
  scriptId: string
  decision: Decision
}

export type Request =
  | { type: "page" }
  | { type: "categories" }
  | { type: "entries"; href: string }
  | { type: "running" }
  | { type: "release" }
  | { type: "read-evaluation"; includeReference?: boolean }
  | { type: "hide-reference" }
  /** Draws the question and sample answer that `read-evaluation` showed into a PNG (a data URL), without the screen. */
  | { type: "draw-reference" }
  /** The question and sample answer as HTML and Markdown, for the dataset; read while the reference is shown. */
  | { type: "read-question" }
  | { type: "viewport" }
  | { type: "scroll-to"; y: number }
  | { type: "show-approval"; approval: Approval }
  | { type: "close-approval" }
  /**
   * Fills the open script's marks and annotated pages and submits it ("Submit & Next"). The tab then navigates.
   * `early` (the early portal scrape): the page may have been read before it finished loading, so the submit
   * also waits out the 5-second floor and checks the account's running script itself, just before sending.
   */
  | { type: "submit"; scriptId: string; marks: number; pages: SubmitPage[]; early?: true }
  /** Presses the page's own Exit button for the open script. The tab then navigates. */
  | { type: "exit"; scriptId: string }

export interface Replies {
  page: { kind: PageKind; url: string }
  categories: Category[]
  entries: Entry[]
  running: Running | null
  release: { released: boolean; message: string }
  "read-evaluation": Evaluation
  "hide-reference": null
  "draw-reference": string
  "read-question": QuestionText | null
  viewport: Viewport
  "scroll-to": Viewport
  "show-approval": null
  "close-approval": null
  submit: null
  exit: null
}

export type Reply<T extends Request["type"]> = { ok: true; value: Replies[T] } | { ok: false; error: string }

/** Stable identity of a question entry; `pendingQuestion` changes as scripts are graded. */
export const entryKey = (p: Record<string, string | number | undefined>) =>
  [p.examId, p.courseId, p.subjectId, p.uniqueSet, p.uniqueSetQuestionSerial, p.questionVersion].join("~")

/**
 * Whether two entry keys can name the same question. Only the parts both keys
 * have are compared (the exam must be among them), so a key the portal gave
 * only in part still matches; a full key matches only itself.
 */
export function sameQuestion(a: string, b: string) {
  const x = a.split("~")
  const y = b.split("~")
  if (!x[0] || x[0] !== y[0]) return false
  return x.every((part, i) => !part || !y[i] || part === y[i])
}

/**
 * A key in words when nothing better is known: just the exam. The question
 * serial in the key is the portal's own numbering, not the label the teacher
 * sees (`U1-Q3` can be serial 2), so it is left out.
 */
export function describeKey(key: string) {
  const exam = key.split("~")[0]
  return exam ? `exam ${exam}` : key
}

/** Whether the running script is the one the tab shows: the same question and, when both say, the same student. */
export function sameScript(running: Running, shown: { key: string; studentId: string }) {
  if (!sameQuestion(running.key, shown.key)) return false
  return !running.studentId || !shown.studentId || running.studentId === shown.studentId
}

/**
 * Why the portal did not show a category's question list, or null if it did. The portal sends the list
 * request back to its index page when the teacher must do something first ("Please complete your students
 * review request."), with the reason in an alert there: an empty list would hide it. `asked` is the list's
 * path, `landed` where the request ended, `alerts` the text of that page's alerts.
 */
export function listRefusal(asked: string, landed: string, alerts: string[]) {
  const path = (url: string) => new URL(url, "https://portal.invalid").pathname.replace(/\/+$/, "").toLowerCase()
  if (path(asked) === path(landed)) return null
  const said = alerts
    .map((text) => text.replace(/\s+/g, " ").trim().replace(/^[×✕x]\s+/i, "").replace(/^error!?\s*/i, "").trim())
    .find(Boolean)
  return said
    ? `The portal will not list this category's questions: "${said}" The teacher must deal with that in the portal first.`
    : `The portal will not list this category's questions: it sent the request to ${new URL(landed, "https://portal.invalid").pathname} instead. Ask the teacher to check the portal.`
}
