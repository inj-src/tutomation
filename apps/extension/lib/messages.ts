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
  label: string
  subject: string
  pending: number
  params: Record<string, string>
}

export interface Running {
  key: string
  flow: Flow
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
  /** The solver's marks; the teacher may change them. */
  marks: number
  confidence: number
  flags: string[]
  summary: string
  reference: string
  pages: string[]
}

export type DecisionAction = "approve" | "resolve" | "skip"

export interface Decision {
  action: DecisionAction
  marks: number
  /** Always logged; for "resolve" it is also the solver's hint. */
  comment: string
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
  | { type: "read-evaluation" }
  | { type: "hide-reference" }
  | { type: "viewport" }
  | { type: "scroll-to"; y: number }
  | { type: "show-approval"; approval: Approval }
  | { type: "close-approval" }

export interface Replies {
  page: { kind: PageKind; url: string }
  categories: Category[]
  entries: Entry[]
  running: Running | null
  release: { released: boolean; message: string }
  "read-evaluation": Evaluation
  "hide-reference": null
  viewport: Viewport
  "scroll-to": Viewport
  "show-approval": null
  "close-approval": null
}

export type Reply<T extends Request["type"]> = { ok: true; value: Replies[T] } | { ok: false; error: string }

/** Stable identity of a question entry; `pendingQuestion` changes as scripts are graded. */
export const entryKey = (p: Record<string, string | number | undefined>) =>
  [p.examId, p.courseId, p.subjectId, p.uniqueSet, p.uniqueSetQuestionSerial, p.questionVersion].join("~")
