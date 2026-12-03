import { sql } from "drizzle-orm"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { openDataset, type Dataset } from "./db"
import { saveAttempt, saveDecisions, saveDriverCalls, saveDriverEvents, saveFile, type AttemptCapture } from "./save"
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
  let imagesDir: string
  beforeAll(async () => {
    imagesDir = await mkdtemp(join(tmpdir(), "dataset-images-"))
    dataset = await openDataset(TEST_URL, imagesDir)
    await dataset.db.execute(sql`truncate images, questions, scripts, attempts, attempt_images, exchanges, steps, decisions, driver_calls, driver_events, files restart identity cascade`)
  })
  afterAll(async () => {
    await dataset?.close()
    await rm(imagesDir, { recursive: true, force: true })
  })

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
      exchanges: [{ seq: 0, atMs: 0, ms: 100, status: 200, url: "u", request: { input: ["sha256:x"] }, response: { id: "r" }, headers: { "x-codex-primary-used-percent": "42" } }],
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
    expect((await dataset.db.execute(sql`select headers from exchanges`)).rows[0]).toEqual({ headers: { "x-codex-primary-used-percent": "42" } })
    expect(await count("steps")).toBe(1)
    const [question] = (await dataset.db.execute(sql`select set, serial, version from questions`)).rows
    expect(question).toEqual({ set: 1, serial: 10, version: 1 })
    // Each image is a file named by its hash, the database holding its path only.
    const rows = (await dataset.db.execute(sql`select sha256, path from images`)).rows as { sha256: string; path: string }[]
    for (const row of rows) {
      expect(createHash("sha256").update(await readFile(join(imagesDir, row.path))).digest("hex")).toBe(row.sha256)
    }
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

  it("saves a driver call once, filling in its request and reply later, with the images it names", async () => {
    const call = { at: "2026-12-01T10:08:00.000Z", model: "gpt-6.1-terra-low", messages: 4, sent: 3, ms: 900 }
    expect(await saveDriverCalls(dataset, [call])).toBe(1)
    const data = Buffer.from([1, 2, 3]).toString("base64")
    const hash = createHash("sha256").update(Buffer.from([1, 2, 3])).digest("hex")
    const lying = { sha256: "0".repeat(64), mime: "image/png", data }
    expect(await saveDriverCalls(dataset, [{ ...call, request: { prompt: [`sha256:${hash}`] }, response: { text: "ok" } }], [{ sha256: hash, mime: "image/png", data }, lying])).toBe(0)
    const [row] = (await dataset.db.execute(sql`select request, response, raw->>'ms' as ms from driver_calls`)).rows
    expect(row).toEqual({ request: { prompt: [`sha256:${hash}`] }, response: { text: "ok" }, ms: "900" })
    const shown = (await dataset.db.execute(sql`select sha256 from images where sha256 in (${hash}, ${lying.sha256})`)).rows
    expect(shown).toEqual([{ sha256: hash }])
    expect(existsSync(join(imagesDir, hash.slice(0, 2), `${hash}.png`))).toBe(true)
  })

  it("saves a driver log line once", async () => {
    const line = { at: "2026-12-01T10:09:00.000Z", kind: "reply", text: "Submitted." }
    expect(await saveDriverEvents(dataset, [line, line, { at: "bad", kind: "x", text: "y" }])).toBe(1)
    expect(await saveDriverEvents(dataset, [line])).toBe(0)
  })

  it("keeps a file by its path, replacing it when saved again", async () => {
    await saveFile(dataset, { path: "judge/a.json", mime: "application/json", bytes: new TextEncoder().encode("{}") })
    await saveFile(dataset, { path: "judge/a.json", mime: "application/json", bytes: new TextEncoder().encode("[1]") })
    const rows = (await dataset.db.execute(sql`select bytes, data from files`)).rows
    expect(rows).toEqual([{ bytes: 3, data: Buffer.from("[1]").toString("base64") }])
  })
})
