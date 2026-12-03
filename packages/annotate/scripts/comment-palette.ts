import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { commentProblems, commentsTooLong } from "../src/comment-text"
import { plainDashes, REJECTIONS, rejectionComments, sameComment, UPLOAD_ERROR_COMMENT } from "../src/rules"
import type { Mark } from "../src/types"

export interface PaletteCapture {
  run: string
  question: string
  savedAt: string
}

/** Count repeated literal comments, once per script, before that question's first held-out capture. */
export async function learnPalettes(root: string, captures: PaletteCapture[], heldOut: PaletteCapture[]) {
  const cutoffs = new Map<string, number>()
  for (const { question, savedAt } of heldOut) {
    const time = Date.parse(savedAt)
    if (!question || !Number.isFinite(time)) throw new Error("A held-out capture is missing question identity or capture time")
    cutoffs.set(question, Math.min(time, cutoffs.get(question) ?? Infinity))
  }
  const fixedComments = [...REJECTIONS.flatMap((flag) => rejectionComments(flag)), UPLOAD_ERROR_COMMENT]
  const counts = new Map<string, Map<string, number>>()
  for (const { run, question, savedAt } of captures) {
    if (!(Date.parse(savedAt) < (cutoffs.get(question) ?? -Infinity))) continue
    const recorded = await readFile(join(root, run, "extension", "solution.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    if (!recorded) continue
    const solution = JSON.parse(recorded) as { result?: unknown; pages?: { marks: Mark[] }[] }
    if (!solution.result) continue
    const comments = new Set(solution.pages?.flatMap(({ marks }) => marks.filter((m) => m.kind === "comment" && m.text).map((m) => plainDashes(m.text!).normalize("NFC").trim())))
    const tally = counts.get(question) ?? new Map<string, number>()
    counts.set(question, tally)
    for (const comment of comments) if (comment) tally.set(comment, (tally.get(comment) ?? 0) + 1)
  }
  return new Map([...counts].map(([question, tally]) => [
    question,
    [...tally.entries()]
      .filter(([text, count]) => count >= 2 && !/#\d+\b/u.test(text) && !fixedComments.some((fixed) => sameComment(fixed, text)) && !commentProblems(text).length && !commentsTooLong([text]))
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, 8)
      .map(([text]) => text),
  ]))
}
