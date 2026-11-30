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
 *   the tool calls in between (like fx's own compaction does);
 * - within the turns left, only the latest tool steps go in full. A yolo batch
 *   grades and submits inline, so one turn can hold hundreds of scripts.
 *
 * Old turns are cut DROP_STEP at a time and old steps CUT_STEPS at a time, so
 * between cuts the prompt only grows at its end and the model's prompt cache
 * keeps working.
 */

/** Turns always sent in full; a script takes about two. */
export const KEEP_TURNS = 6
/** How many old turns are cut at once. */
export const DROP_STEP = 10

/** Tool steps (a model call and its results) always sent in full; a script takes about two. */
export const KEEP_STEPS = 12
/** How many old tool steps are cut at once. */
export const CUT_STEPS = 20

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

const hasCall = (message: PromptMessage) => message.role === "assistant" && parts(message).some((part) => part.type === "tool-call")

/** Leaves out the tool calls (and their results) of all but the latest steps, keeping any words. */
function trimSteps(prompt: PromptMessage[]): { prompt: PromptMessage[]; dropped: number } {
  const steps = prompt.filter(hasCall).length
  const dropped = Math.max(0, Math.floor((steps - KEEP_STEPS) / CUT_STEPS) * CUT_STEPS)
  if (!dropped) return { prompt, dropped }
  let seen = 0
  const trimmed = prompt.flatMap((message) => {
    if (!hasCall(message) || seen++ >= dropped) return [message]
    const text = parts(message).filter((part) => part.type === "text" && part.text)
    return text.length ? [{ ...message, content: text }] : []
  })
  // `paired` then drops the results whose calls went.
  return { prompt: trimmed, dropped }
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
  const old = turns.slice(0, cut)
  const turnsLeftOut = old.filter((turn) => textOf(turn[0]!).trimStart().startsWith(AUTOMATED)).length
  const kept = old.filter((turn) => !textOf(turn[0]!).trimStart().startsWith(AUTOMATED)).flatMap(words)
  const steps = trimSteps(turns.slice(cut).flat())
  if (!cut && !steps.dropped) return prompt
  const left = [turnsLeftOut && `${turnsLeftOut} earlier ${AUTOMATED} turns`, steps.dropped && `the tool calls of ${steps.dropped} earlier steps`].filter(Boolean)
  const note: PromptMessage = {
    role: "system",
    content: `${left.join(" and ")} are left out to save tokens. The latest ones below show where the work stands.`,
  }
  return paired([...head, note, ...kept, ...steps.prompt]) as M[]
}
