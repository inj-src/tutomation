/**
 * Keeps the driver's prompt small over a long batch.
 *
 * fx resends the whole conversation with every model request and, believing
 * the model's context window is very large, never compacts a batch: by script
 * 300 each request carried ~70k tokens, almost all of it old `[tutomation]`
 * turns (a script's result, the driver's `submit`, its output). The driver
 * needs none of that to grade the next script, so the bridge leaves it out:
 *
 * - the latest turns go in full;
 * - older `[tutomation]` turns are dropped;
 * - older teacher turns keep only their words and the driver's replies, not
 *   the tool calls in between (like fx's own compaction does).
 *
 * Old turns are cut DROP_STEP at a time, so between cuts the prompt only grows
 * at its end and the model's prompt cache keeps working.
 */

/** Turns always sent in full; a script takes about two. */
export const KEEP_TURNS = 6
/** How many old turns are cut at once. */
export const DROP_STEP = 10

/** Turns the extension typed for the driver start with this. */
const AUTOMATED = "[tutomation]"

export type PromptMessage = { role: string; content: unknown }
type Part = { type?: string; text?: string; toolCallId?: string }

const parts = (message: PromptMessage): Part[] => (Array.isArray(message.content) ? (message.content as Part[]) : [])
const textOf = (message: PromptMessage) =>
  typeof message.content === "string"
    ? message.content
    : parts(message)
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("")

/** A teacher turn without its tool traffic: their message and the driver's replies. */
function words(turn: PromptMessage[]): PromptMessage[] {
  return turn.flatMap((message) => {
    if (message.role === "user") return [message]
    if (message.role !== "assistant") return []
    if (typeof message.content === "string") return message.content ? [message] : []
    const text = parts(message).filter((part) => part.type === "text" && part.text)
    return text.length ? [{ ...message, content: text }] : []
  })
}

/** Drops tool calls without results and results without calls, which the model API rejects. */
function paired(prompt: PromptMessage[]): PromptMessage[] {
  const ids = (role: string, type: string) =>
    new Set(
      prompt
        .filter((m) => m.role === role)
        .flatMap((m) =>
          parts(m)
            .filter((p) => p.type === type)
            .map((p) => p.toolCallId),
        ),
    )
  const calls = ids("assistant", "tool-call")
  const results = ids("tool", "tool-result")
  return prompt.flatMap((message) => {
    if (!Array.isArray(message.content) || (message.role !== "assistant" && message.role !== "tool")) return [message]
    const kept = parts(message).filter(
      (part) => (part.type !== "tool-call" || results.has(part.toolCallId)) && (part.type !== "tool-result" || calls.has(part.toolCallId)),
    )
    if (kept.length === parts(message).length) return [message]
    return kept.length ? [{ ...message, content: kept }] : []
  })
}

/** The prompt the driver model gets: see the file comment. */
export function trimPrompt<M extends PromptMessage>(prompt: M[]): M[] {
  const head: PromptMessage[] = []
  const turns: PromptMessage[][] = []
  for (const message of prompt) {
    if (message.role === "user") turns.push([message])
    else if (turns.length) turns.at(-1)!.push(message)
    else head.push(message)
  }
  const cut = Math.max(0, Math.floor((turns.length - KEEP_TURNS) / DROP_STEP) * DROP_STEP)
  if (!cut) return prompt
  const old = turns.slice(0, cut)
  const dropped = old.filter((turn) => textOf(turn[0]!).trimStart().startsWith(AUTOMATED)).length
  const note: PromptMessage = {
    role: "system",
    content: `${dropped} earlier ${AUTOMATED} turns are left out to save tokens. The latest turns below show where the work stands.`,
  }
  const kept = old.filter((turn) => !textOf(turn[0]!).trimStart().startsWith(AUTOMATED)).flatMap(words)
  return paired([...head, note, ...kept, ...turns.slice(cut).flat()]) as M[]
}
