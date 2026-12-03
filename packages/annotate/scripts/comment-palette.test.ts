import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { learnPalettes } from "./comment-palette"

it("learns only from earlier scripts for the exact question", async () => {
  const root = await mkdtemp(join(tmpdir(), "comment-palette-"))
  try {
    const before = "2026-01-01T10:00:00Z"
    const atCutoff = "2026-01-01T11:00:00Z"
    const after = "2026-01-01T12:00:00Z"
    const samples = [
      { run: "early-a", question: "a", savedAt: before, words: ["Historical comment", "Repeated on one script", "Repeated on one script"] },
      { run: "early-b", question: "a", savedAt: before, words: ["Historical comment"] },
      { run: "other-question", question: "b", savedAt: before, words: ["Repeated on one script"] },
      { run: "held-out", question: "a", savedAt: atCutoff, words: ["Repeated on one script", "Later comment"] },
      { run: "later", question: "a", savedAt: after, words: ["Repeated on one script", "Later comment"] },
    ]
    for (const sample of samples) {
      const dir = join(root, sample.run, "extension")
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "solution.json"), JSON.stringify({ result: { marks: 1 }, pages: [{ marks: sample.words.map((text) => ({ kind: "comment", text })) }] }))
    }
    expect(await learnPalettes(root, samples, [samples[3]!])).toEqual(new Map([["a", ["Historical comment"]]]))
  } finally {
    await rm(root, { recursive: true })
  }
})
