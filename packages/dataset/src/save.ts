import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"

import type { Dataset } from "./db"
import { writeImage } from "./images"
import { attemptImages, attempts, decisions, driverCalls, driverEvents, exchanges, files, images, questions, scripts, steps } from "./schema"
import type { Trace } from "./trace"

export interface ImageFile {
  mime: string
  bytes: Uint8Array
}

export interface AttemptCapture {
  question: {
    /** `examId~courseId~subjectId~set~serial~version`. */
    key: string
    flow?: string | null
    maxMarks?: number | null
    reference: ImageFile
    questionMd?: string | null
    /** The question as the page served it (the extension's `QuestionText`, less its Markdown). */
    html?: { questionHtml: string; answerHtml: string | null; styles: string; meta: unknown } | null
  }
  script: { portalId: string; pages: ImageFile[]; folder?: string | null }
  attempt: {
    source: "extension" | "prototype"
    variant?: string
    model?: string | null
    solvedAt: string
    note?: string | null
    referenceMode?: "image" | "text" | null
    result: { marks: number; summary?: string; confidence?: number; flags?: string[] } | null
    stopReason?: string | null
    error?: string | null
    pages?: unknown
    metrics?: unknown
    usage?: unknown
    seconds?: number | null
    options?: unknown
    transcript?: string | null
    git?: { commit: string | null; dirty: boolean | null }
    /** The whole solution.json or result.json. */
    raw: unknown
    annotated: ImageFile[]
  }
  trace?: Trace | null
}

type Tx = Parameters<Parameters<Dataset["db"]["transaction"]>[0]>[0]

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** Writes each image's file (once) and lists it; resolves to their hashes in order. */
async function putImages(tx: Tx, dir: string, files: ImageFile[]) {
  const rows = new Map(files.map((f) => [sha256(f.bytes), f]))
  if (rows.size) {
    const values = await Promise.all([...rows].map(async ([hash, f]) => ({ sha256: hash, mime: f.mime, bytes: f.bytes.length, path: await writeImage(dir, hash, f.mime, f.bytes) })))
    await tx.insert(images).values(values).onConflictDoNothing()
  }
  return files.map((f) => sha256(f.bytes))
}

/** Postgres refuses NUL in text and jsonb; a model once wrote one in a comment. It becomes U+FFFD, still visible. */
function withoutNul<T>(value: T): T {
  if (typeof value === "string") return (value.includes("\u0000") ? value.replaceAll("\u0000", "\uFFFD") : value) as T
  if (Array.isArray(value)) return value.map(withoutNul) as T
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutNul(v)])) as T
  return value
}

const numberOr = (value: string | undefined) => (value !== undefined && /^\d+$/.test(value) ? Number(value) : null)

/**
 * Saves one attempt with its question, script, images and trace. Saving the same
 * attempt again (same script, source, variant and time) changes nothing.
 * Resolves to the attempt's id, or null when it was already saved.
 */
export async function saveAttempt({ db, imagesDir }: Dataset, capture: AttemptCapture): Promise<number | null> {
  const { question, script, attempt, trace } = withoutNul(capture)
  const [examId = "", courseId, subjectId, set, serial, version] = question.key.split("~")
  return db.transaction(async (tx) => {
    const [referenceSha] = await putImages(tx, imagesDir, [question.reference])
    await tx
      .insert(questions)
      .values({
        key: question.key,
        examId,
        courseId,
        subjectId,
        set: numberOr(set),
        serial: numberOr(serial),
        version: numberOr(version),
        flow: question.flow,
        maxMarks: question.maxMarks,
        referenceSha,
        questionMd: question.questionMd,
        questionHtml: question.html?.questionHtml,
        answerHtml: question.html?.answerHtml,
        styles: question.html?.styles,
        textMeta: question.html?.meta,
      })
      .onConflictDoUpdate({
        target: questions.key,
        set: {
          referenceSha,
          flow: sql`coalesce(excluded.flow, ${questions.flow})`,
          maxMarks: sql`coalesce(excluded.max_marks, ${questions.maxMarks})`,
          questionMd: sql`coalesce(excluded.question_md, ${questions.questionMd})`,
          questionHtml: sql`coalesce(excluded.question_html, ${questions.questionHtml})`,
          answerHtml: sql`coalesce(excluded.answer_html, ${questions.answerHtml})`,
          styles: sql`coalesce(excluded.styles, ${questions.styles})`,
          textMeta: sql`coalesce(excluded.text_meta, ${questions.textMeta})`,
          updatedAt: sql`now()`,
        },
      })
    const pageShas = await putImages(tx, imagesDir, script.pages)
    const [scriptRow] = await tx
      .insert(scripts)
      .values({ questionKey: question.key, portalId: script.portalId, flow: question.flow, maxMarks: question.maxMarks, pageShas, folder: script.folder })
      .onConflictDoUpdate({ target: [scripts.questionKey, scripts.portalId], set: { pageShas, folder: sql`coalesce(excluded.folder, ${scripts.folder})` } })
      .returning({ id: scripts.id })

    const [row] = await tx
      .insert(attempts)
      .values({
        scriptId: scriptRow!.id,
        source: attempt.source,
        variant: attempt.variant ?? "",
        model: attempt.model,
        solvedAt: new Date(attempt.solvedAt),
        note: attempt.note,
        referenceSha,
        referenceMode: attempt.referenceMode,
        finished: attempt.result !== null,
        marks: attempt.result?.marks,
        maxMarks: question.maxMarks,
        confidence: attempt.result?.confidence,
        summary: attempt.result?.summary,
        flags: attempt.result?.flags,
        stopReason: attempt.stopReason,
        error: attempt.error,
        pages: attempt.pages,
        metrics: attempt.metrics,
        usage: attempt.usage,
        seconds: attempt.seconds,
        options: attempt.options,
        gitCommit: attempt.git?.commit,
        gitDirty: attempt.git?.dirty,
        transcript: attempt.transcript,
        raw: attempt.raw ?? {},
      })
      .onConflictDoNothing()
      .returning({ id: attempts.id })
    if (!row) return null

    const annotated = await putImages(tx, imagesDir, attempt.annotated)
    const sent = trace ? await putImages(tx, imagesDir, trace.images) : []
    const shown = [...annotated.map((sha, idx) => ({ kind: "annotated", idx, sha256: sha })), ...sent.map((sha, idx) => ({ kind: "sent", idx, sha256: sha }))]
    if (shown.length) await tx.insert(attemptImages).values(shown.map((s) => ({ attemptId: row.id, ...s })))
    if (trace?.exchanges.length)
      await tx.insert(exchanges).values(trace.exchanges.map((e) => ({ attemptId: row.id, seq: e.seq, atMs: e.atMs, ms: e.ms, status: e.status, url: e.url, request: e.request ?? {}, response: e.response, headers: e.headers ?? null })))
    if (trace?.steps.length)
      await tx
        .insert(steps)
        .values(trace.steps.map((s) => ({ attemptId: row.id, seq: s.seq, kind: s.kind, name: s.name, input: s.input, output: s.output, isError: s.isError, atMs: s.atMs, ms: s.ms })))
    return row.id
  })
}

/** One line of the extension's decision log (`LogEntry` in apps/extension/lib/log.ts). */
export interface DecisionEntry {
  at: string
  scriptId: string
  entry: string
  decision: string
  solverMarks?: number
  maxMarks?: number
  confidence?: number
  flags?: string[]
  auto?: boolean
  submitted?: boolean
  model?: string
}

/** Saves decision log lines; lines already saved are skipped. Resolves to how many were new. */
export async function saveDecisions({ db }: Dataset, entries: DecisionEntry[]) {
  const rows = withoutNul(entries)
    .filter((e) => e && typeof e.scriptId === "string" && typeof e.entry === "string" && typeof e.decision === "string" && !Number.isNaN(Date.parse(e.at)))
    .map((e) => ({
      portalId: e.scriptId,
      questionKey: e.entry,
      at: new Date(e.at),
      decision: e.decision,
      solverMarks: e.solverMarks,
      maxMarks: e.maxMarks,
      confidence: e.confidence,
      flags: e.flags,
      auto: e.auto,
      submitted: e.submitted,
      model: e.model,
      raw: e,
    }))
  if (!rows.length) return 0
  const saved = await db.insert(decisions).values(rows).onConflictDoNothing().returning({ id: decisions.id })
  return saved.length
}

/** One driver call (`DriverCall` in apps/extension/lib/log.ts), with its request and reply when recorded. */
export interface DriverCallEntry {
  at: string
  model: string
  messages?: number
  sent?: number
  firstOutputMs?: number | null
  ms?: number
  tokens?: unknown
  error?: string
  request?: unknown
  response?: unknown
}

export interface DriverImage {
  sha256: string
  mime: string
  /** Base64. */
  data: string
}

/**
 * Saves driver calls; a call already saved gains its request and reply if it had none.
 * `images` are the ones their requests name as `sha256:<hash>`, base64. Resolves to how many calls were new.
 */
export async function saveDriverCalls({ db, imagesDir }: Dataset, entries: DriverCallEntry[], shown: DriverImage[] = []) {
  const valid = shown.filter((i) => i && /^[0-9a-f]{64}$/.test(i.sha256) && typeof i.mime === "string" && typeof i.data === "string")
  for (const image of valid) {
    const bytes = Buffer.from(image.data, "base64")
    if (sha256(bytes) !== image.sha256) continue
    const path = await writeImage(imagesDir, image.sha256, image.mime, bytes)
    await db.insert(images).values({ sha256: image.sha256, mime: image.mime, bytes: bytes.length, path }).onConflictDoNothing()
  }
  const rows = withoutNul(entries)
    .filter((e) => e && typeof e.model === "string" && !Number.isNaN(Date.parse(e.at)))
    .map(({ request, response, ...call }) => ({
      at: new Date(call.at),
      model: call.model,
      messages: call.messages,
      sent: call.sent,
      firstOutputMs: call.firstOutputMs,
      ms: call.ms,
      tokens: call.tokens,
      error: call.error,
      request,
      response,
      raw: call,
    }))
  let saved = 0
  for (const row of rows) {
    const [inserted] = await db
      .insert(driverCalls)
      .values(row)
      .onConflictDoUpdate({
        target: [driverCalls.at, driverCalls.model],
        set: { request: sql`coalesce(${driverCalls.request}, excluded.request)`, response: sql`coalesce(${driverCalls.response}, excluded.response)` },
      })
      .returning({ fresh: sql<boolean>`xmax = 0` })
    if (inserted?.fresh) saved++
  }
  return saved
}

/** Saves driver log lines and nudges; the same line is saved once. Resolves to how many were new. */
export async function saveDriverEvents({ db }: Dataset, events: { at: string; kind: string; text: string }[]) {
  const rows = withoutNul(events)
    .filter((e) => e && typeof e.kind === "string" && typeof e.text === "string" && !Number.isNaN(Date.parse(e.at)))
    .map((e) => ({ hash: createHash("sha256").update(`${e.at}\n${e.kind}\n${e.text}`).digest("hex"), at: new Date(e.at), kind: e.kind, text: e.text }))
  let saved = 0
  for (let i = 0; i < rows.length; i += 500) saved += (await db.insert(driverEvents).values(rows.slice(i, i + 500)).onConflictDoNothing().returning({ hash: driverEvents.hash })).length
  return saved
}

/** Saves (or replaces) a file kept for later, by its path under runs/. */
export async function saveFile({ db }: Dataset, file: { path: string; mime: string; bytes: Uint8Array; modifiedAt?: Date }) {
  const row = { path: file.path, mime: file.mime, bytes: file.bytes.length, data: Buffer.from(file.bytes).toString("base64"), modifiedAt: file.modifiedAt }
  await db.insert(files).values(row).onConflictDoUpdate({ target: files.path, set: { mime: row.mime, bytes: row.bytes, data: row.data, modifiedAt: row.modifiedAt } })
}
