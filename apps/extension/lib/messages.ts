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

export type Request =
  | { type: "page" }
  | { type: "categories" }
  | { type: "entries"; href: string }
  | { type: "running" }
  | { type: "release" }
  | { type: "read-evaluation" }
  | { type: "hide-reference" }

export interface Replies {
  page: { kind: PageKind; url: string }
  categories: Category[]
  entries: Entry[]
  running: Running | null
  release: { released: boolean; message: string }
  "read-evaluation": Evaluation
  "hide-reference": null
}

export type Reply<T extends Request["type"]> = { ok: true; value: Replies[T] } | { ok: false; error: string }

/** Stable identity of a question entry; `pendingQuestion` changes as scripts are graded. */
export const entryKey = (p: Record<string, string | number | undefined>) =>
  [p.examId, p.courseId, p.subjectId, p.uniqueSet, p.uniqueSetQuestionSerial, p.questionVersion].join("~")
