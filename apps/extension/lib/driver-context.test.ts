import { describe, expect, it } from "vitest"
import { DROP_STEP, KEEP_TURNS, trimPrompt, type PromptMessage } from "./driver-context"

const system: PromptMessage = { role: "system", content: "You are fx." }
const user = (text: string): PromptMessage => ({ role: "user", content: [{ type: "text", text }] })
const call = (id: string): PromptMessage => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "shell", input: {} }],
})
const result = (id: string): PromptMessage => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: id,
      toolName: "shell",
      output: { type: "text", value: "x".repeat(500) },
    },
  ],
})
const reply = (text: string): PromptMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
})

/** The teacher's batch request, then `n` automated script turns. */
function batch(n: number): PromptMessage[] {
  const prompt = [system, user("grade u2-q4, at most 1000 scripts"), call("t1"), result("t1"), reply("Starting U2-Q4.")]
  for (let i = 0; i < n; i++)
    prompt.push(user(`[tutomation] Solved script ${i}`), call(`c${i}`), result(`c${i}`), reply(`${i + 1} U2-Q4 submissions are confirmed.`))
  return prompt
}
const texts = (prompt: PromptMessage[]) =>
  prompt.flatMap((m) => (Array.isArray(m.content) ? m.content : [m.content]).map((p) => (typeof p === "string" ? p : (p.text ?? p.type))))

describe("the driver's prompt", () => {
  it("goes as fx sent it while the batch is short", () => {
    const prompt = batch(KEEP_TURNS + DROP_STEP - 2)
    expect(trimPrompt(prompt)).toBe(prompt)
  })

  it("leaves out old automated turns but keeps the teacher's request and the latest turns", () => {
    const trimmed = trimPrompt(batch(300))
    const said = texts(trimmed)
    expect(said).toContain("grade u2-q4, at most 1000 scripts")
    expect(said).toContain("Starting U2-Q4.")
    expect(said).toContain("[tutomation] Solved script 299")
    expect(said).toContain("300 U2-Q4 submissions are confirmed.")
    expect(said).not.toContain("[tutomation] Solved script 100")
    expect(trimmed.length).toBeLessThan(2 + 2 + 2 + (KEEP_TURNS + DROP_STEP) * 4)
  })

  it("drops the teacher turn's tool traffic with no call left without its result", () => {
    const trimmed = trimPrompt(batch(300))
    const ids = (type: string) =>
      trimmed
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((p) => p.type === type)
        .map((p) => p.toolCallId)
    expect(ids("tool-call")).not.toContain("t1")
    expect(ids("tool-call").sort()).toEqual(ids("tool-result").sort())
  })

  it("changes its older part only every few turns, so the prompt cache keeps working", () => {
    const at = (n: number) => JSON.stringify(trimPrompt(batch(n)).slice(0, 8))
    const first = KEEP_TURNS + DROP_STEP * 3 - 1 // the turn count right after a cut, counting the teacher's
    for (let n = first; n < first + DROP_STEP - 1; n++) expect(at(n + 1)).toBe(at(first))
    expect(at(first + DROP_STEP)).not.toBe(at(first))
  })
})
