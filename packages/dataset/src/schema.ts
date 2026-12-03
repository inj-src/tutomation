/**
 * Everything a grade is made of, kept to train a model that grades like the
 * solver (gpt-6.1-terra): the question, the student's pages, every attempt with
 * its exact model requests and replies, each tool call, and what the teacher
 * decided. It holds real student scripts: the database is local and never leaves
 * this machine.
 *
 * Images are files on disk, outside the repo, one per SHA-256 of their bytes
 * (src/images.ts); the `images` table lists them and every other table points
 * at them by that hash. Inside stored model requests, each image's data URL is
 * replaced with `sha256:<hash>`.
 */
import { boolean, index, integer, jsonb, pgTable, primaryKey, real, serial, text, timestamp, unique } from "drizzle-orm/pg-core"

const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow()

export const images = pgTable("images", {
  sha256: text("sha256").primaryKey(),
  mime: text("mime").notNull(),
  bytes: integer("bytes").notNull(),
  /** The file under the images folder (`ab/ab12….jpg`). */
  path: text("path").notNull(),
  createdAt: created(),
})

/** A portal question: one per `examId~courseId~subjectId~set~serial~version` key. */
export const questions = pgTable("questions", {
  key: text("key").primaryKey(),
  examId: text("exam_id").notNull(),
  courseId: text("course_id"),
  subjectId: text("subject_id"),
  set: integer("set"),
  serial: integer("serial"),
  version: integer("version"),
  flow: text("flow"),
  maxMarks: real("max_marks"),
  /** The latest screenshot of the question and its sample answer. */
  referenceSha: text("reference_sha").references(() => images.sha256),
  /** The question and sample answer as Markdown (Bangla in Unicode, maths in LaTeX), when converted. */
  questionMd: text("question_md"),
  /** The question and sample answer as the portal served them, with the page's font styles. */
  questionHtml: text("question_html"),
  answerHtml: text("answer_html"),
  styles: text("styles"),
  /** How the Markdown was made: fonts seen, formulas without TeX, figures. */
  textMeta: jsonb("text_meta"),
  createdAt: created(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

/** One student's answer to one question, as the portal served it. */
export const scripts = pgTable(
  "scripts",
  {
    id: serial("id").primaryKey(),
    questionKey: text("question_key")
      .notNull()
      .references(() => questions.key),
    /** The portal's evaluation id for this script. */
    portalId: text("portal_id").notNull(),
    flow: text("flow"),
    maxMarks: real("max_marks"),
    /** The page photos in order, as the portal served them. */
    pageShas: text("page_shas").array().notNull(),
    /** The `runs/` folder it was captured to, if any. */
    folder: text("folder"),
    createdAt: created(),
  },
  (t) => [unique("scripts_question_portal").on(t.questionKey, t.portalId)],
)

/** One grading of a script: by the extension (a real grade) or by the prototype (an experiment). */
export const attempts = pgTable(
  "attempts",
  {
    id: serial("id").primaryKey(),
    scriptId: integer("script_id")
      .notNull()
      .references(() => scripts.id),
    /** `extension` (graded for real) or `prototype` (an A/B variant). */
    source: text("source").notNull(),
    /** The prototype's variant name; empty for the extension. */
    variant: text("variant").notNull().default(""),
    /** e.g. `gpt-6.1-terra-low`. */
    model: text("model"),
    solvedAt: timestamp("solved_at", { withTimezone: true }).notNull(),
    /** The teacher's note when they asked for this re-solve. */
    note: text("note"),
    referenceSha: text("reference_sha").references(() => images.sha256),
    /** How the question reached the model: `image` or `text`. */
    referenceMode: text("reference_mode"),
    finished: boolean("finished").notNull(),
    marks: real("marks"),
    maxMarks: real("max_marks"),
    confidence: real("confidence"),
    summary: text("summary"),
    flags: text("flags").array(),
    stopReason: text("stop_reason"),
    error: text("error"),
    /** The final marks on each page with their boxes (the solver's `pages()`). */
    pages: jsonb("pages"),
    /** Timings, tokens and per-call figures (the extension's `SolveMetrics`, or the prototype's calls). */
    metrics: jsonb("metrics"),
    usage: jsonb("usage"),
    seconds: integer("seconds"),
    /** Solver options and anything else that shaped the attempt. */
    options: jsonb("options"),
    gitCommit: text("git_commit"),
    gitDirty: boolean("git_dirty"),
    /** The prototype's transcript.md. */
    transcript: text("transcript"),
    /** The whole solution.json or result.json, as written. */
    raw: jsonb("raw").notNull(),
    createdAt: created(),
  },
  (t) => [unique("attempts_once").on(t.scriptId, t.source, t.variant, t.solvedAt), index("attempts_model").on(t.model)],
)

/** Images an attempt produced or sent: the annotated pages, and the exact images in its model requests. */
export const attemptImages = pgTable(
  "attempt_images",
  {
    attemptId: integer("attempt_id")
      .notNull()
      .references(() => attempts.id, { onDelete: "cascade" }),
    /** `annotated` (the pages as submitted) or `sent` (in a model request, in order of first use). */
    kind: text("kind").notNull(),
    idx: integer("idx").notNull(),
    sha256: text("sha256")
      .notNull()
      .references(() => images.sha256),
  },
  (t) => [primaryKey({ columns: [t.attemptId, t.kind, t.idx] })],
)

/** Each model request of an attempt and the model's reply, exactly as sent and received. */
export const exchanges = pgTable(
  "exchanges",
  {
    attemptId: integer("attempt_id")
      .notNull()
      .references(() => attempts.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** From the attempt's start. */
    atMs: integer("at_ms"),
    ms: integer("ms"),
    status: integer("status"),
    url: text("url"),
    /** The request body, with image data URLs replaced by `sha256:<hash>`. */
    request: jsonb("request").notNull(),
    /** The reply: the completed response object when the stream had one, else the raw stream text. */
    response: jsonb("response"),
    /** The reply's headers, cookies left out: the plan's usage headers are how a script's cost is measured. */
    headers: jsonb("headers"),
  },
  (t) => [primaryKey({ columns: [t.attemptId, t.seq] })],
)

/** The attempt's turn as the agent saw it: each tool call with its input and result, and the model's text. */
export const steps = pgTable(
  "steps",
  {
    attemptId: integer("attempt_id")
      .notNull()
      .references(() => attempts.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** `tool` or `text`. */
    kind: text("kind").notNull(),
    name: text("name"),
    input: jsonb("input"),
    output: jsonb("output"),
    isError: boolean("is_error"),
    atMs: integer("at_ms"),
    ms: integer("ms"),
  },
  (t) => [primaryKey({ columns: [t.attemptId, t.seq] })],
)

/** The teacher's decision on a grade, from the extension's decision log. */
export const decisions = pgTable(
  "decisions",
  {
    id: serial("id").primaryKey(),
    portalId: text("portal_id").notNull(),
    questionKey: text("question_key").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** `approve`, `resolve` or `skip`. */
    decision: text("decision").notNull(),
    solverMarks: real("solver_marks"),
    maxMarks: real("max_marks"),
    confidence: real("confidence"),
    flags: text("flags").array(),
    /** Approved by yolo mode, without the teacher's review: the model's own grade, not a human label. */
    auto: boolean("auto"),
    submitted: boolean("submitted"),
    model: text("model"),
    /** The whole log entry. */
    raw: jsonb("raw").notNull(),
    createdAt: created(),
  },
  (t) => [unique("decisions_once").on(t.portalId, t.at), index("decisions_question").on(t.questionKey)],
)

/** Each request the driver (the fx terminal's model) made, and its reply. */
export const driverCalls = pgTable(
  "driver_calls",
  {
    id: serial("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    model: text("model").notNull(),
    /** Messages fx sent, and how many went to the model after trimming old turns. */
    messages: integer("messages"),
    sent: integer("sent"),
    firstOutputMs: integer("first_output_ms"),
    ms: integer("ms"),
    tokens: jsonb("tokens"),
    error: text("error"),
    /** The prompt as sent (images as `sha256:<hash>`), the tools and the settings; absent for calls from before 2026-12-02. */
    request: jsonb("request"),
    /** The reply: its text, reasoning and the stream's other parts (tool calls, usage). */
    response: jsonb("response"),
    raw: jsonb("raw").notNull(),
    createdAt: created(),
  },
  (t) => [unique("driver_calls_once").on(t.at, t.model)],
)

/** The driver's log: what it was told and said, the calls, and the nudges typed into its terminal. */
export const driverEvents = pgTable(
  "driver_events",
  {
    /** SHA-256 of the time, kind and text: the same line is saved once. */
    hash: text("hash").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    createdAt: created(),
  },
  (t) => [index("driver_events_at").on(t.at)],
)

/** Any other file kept for later: eval results and reviews under runs/, by their path there. */
export const files = pgTable("files", {
  path: text("path").primaryKey(),
  mime: text("mime").notNull(),
  bytes: integer("bytes").notNull(),
  /** Base64. */
  data: text("data").notNull(),
  modifiedAt: timestamp("modified_at", { withTimezone: true }),
  createdAt: created(),
})
