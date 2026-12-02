import { sql } from "drizzle-orm"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { openDataset, type Dataset } from "./db"
import { saveAttempt, saveDecisions, type AttemptCapture } from "./save"
import { DEFAULT_DATABASE_URL } from "./url"

/** A throwaway database next to the real one; the tests skip when Postgres is not reachable. */
const TEST_URL = DEFAULT_DATABASE_URL.replace("/tutomation?", "/tutomation_test?")

async function reachable() {
  const client = new pg.Client({ connectionString: DEFAULT_DATABASE_URL.replace("/tutomation?", "/postgres?") })
  try {
    await client.connect()
    const exists = await client.query("select 1 from pg_database where datname = 'tutomation_test'")
    if (!exists.rowCount) await client.query("create database tutomation_test")
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}

const up = await reachable()

describe.skipIf(!up)("saveAttempt", () => {
  let dataset: Dataset
  beforeAll(async () => {
    dataset = await openDataset(TEST_URL)
    await dataset.db.execute(sql`truncate images, questions, scripts, attempts, attempt_images, exchanges, steps, decisions restart identity cascade`)
  })
  afterAll(() => dataset?.close())

  const bytes = (n: number) => new Uint8Array([n, n + 1, n + 2])
  const capture: AttemptCapture = {
    question: { key: "1~2~3~1~10~1", flow: "saq", maxMarks: 2.5, reference: { mime: "image/png", bytes: bytes(1) } },
    script: { portalId: "42", pages: [{ mime: "image/jpeg", bytes: bytes(2) }, { mime: "image/jpeg", bytes: bytes(1) }] },
    attempt: {
      source: "extension",
      model: "gpt-6.1-terra-low",
      solvedAt: "2026-12-01T10:00:00.000Z",
      result: { marks: 1.5, summary: "ok", confidence: 0.9, flags: [] },
      raw: { result: { marks: 1.5 } },
      annotated: [{ mime: "image/jpeg", bytes: bytes(3) }],
    },
    trace: {
      exchanges: [{ seq: 0, atMs: 0, ms: 100, status: 200, url: "u", request: { input: ["sha256:x"] }, response: { id: "r" } }],
      steps: [{ seq: 0, kind: "tool", name: "finish", input: { marks: 1.5 }, output: "done", isError: false, atMs: 90, ms: 1 }],
      images: [{ sha256: "x", mime: "image/png", bytes: bytes(4) }],
    },
  }

  it("saves an attempt once, its images once each", async () => {
    const id = await saveAttempt(dataset, capture)
    expect(id).toBeTypeOf("number")
    expect(await saveAttempt(dataset, capture)).toBeNull()
    const count = async (table: string) => Number((await dataset.db.execute(sql.raw(`select count(*) as n from ${table}`))).rows[0]!.n)
    // reference = page 2, page 1, annotated, the sent image: 4 distinct images.
    expect(await count("images")).toBe(4)
    expect(await count("attempt_images")).toBe(2)
    expect(await count("exchanges")).toBe(1)
    expect(await count("steps")).toBe(1)
    const [question] = (await dataset.db.execute(sql`select set, serial, version from questions`)).rows
    expect(question).toEqual({ set: 1, serial: 10, version: 1 })
  })

  it("keeps a re-solve as its own attempt", async () => {
    const again = await saveAttempt(dataset, { ...capture, attempt: { ...capture.attempt, solvedAt: "2026-12-01T10:05:00.000Z", note: "part b deserves more" } })
    expect(again).toBeTypeOf("number")
    const rows = (await dataset.db.execute(sql`select note from attempts order by solved_at`)).rows
    expect(rows.map((r) => r.note)).toEqual([null, "part b deserves more"])
  })

  it("stores a NUL the model wrote as U+FFFD", async () => {
    const id = await saveAttempt(dataset, { ...capture, attempt: { ...capture.attempt, solvedAt: "2026-12-01T10:07:00.000Z", result: { marks: 1, summary: "a\u0000b" }, raw: { text: "$\u0000" } } })
    const [row] = (await dataset.db.execute(sql`select summary, raw from attempts where id = ${id}`)).rows
    expect(row).toEqual({ summary: "a\uFFFDb", raw: { text: "$\uFFFD" } })
  })

  it("saves decision log lines once", async () => {
    const entry = { at: "2026-12-01T10:06:00.000Z", scriptId: "42", entry: "1~2~3~1~10~1", decision: "approve", solverMarks: 1.5, auto: false, submitted: true }
    expect(await saveDecisions(dataset, [entry, { bad: true } as never])).toBe(1)
    expect(await saveDecisions(dataset, [entry])).toBe(0)
  })
})
