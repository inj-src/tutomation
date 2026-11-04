import type { Approval, Decision, DecisionMessage } from "./messages"
import { ask, portalTab } from "./portal"

/**
 * The one review waiting for the teacher. Kept in `chrome.storage.session`
 * so closing the dialog (or the panel's re-render) loses nothing; the side
 * panel's header button reopens it.
 */
const KEY = "pending-approval"

const waiting = new Map<string, (decision: Decision) => void>()

browser.runtime.onMessage.addListener((message: DecisionMessage) => {
  if (message?.type !== "approval-decision") return
  const resolve = waiting.get(message.scriptId)
  if (!resolve) return
  waiting.delete(message.scriptId)
  void browser.storage.session.remove(KEY)
  resolve(message.decision)
})

export async function pendingApproval() {
  return ((await browser.storage.session.get(KEY))[KEY] as Approval | undefined) ?? null
}

/** Calls `listener` with whether a review is pending, now and whenever that changes. */
export function watchPending(listener: (pending: boolean) => void) {
  void pendingApproval().then((p) => listener(p !== null))
  const onChanged = (changes: Record<string, unknown>, area: string) => {
    if (area === "session" && KEY in changes) void pendingApproval().then((p) => listener(p !== null))
  }
  browser.storage.onChanged.addListener(onChanged)
  return () => browser.storage.onChanged.removeListener(onChanged)
}

/** Shows the review in the Udvash tab and waits for the teacher's decision. */
export async function requestApproval(approval: Approval, signal?: AbortSignal): Promise<Decision> {
  await browser.storage.session.set({ [KEY]: approval })
  const decided = new Promise<Decision>((resolve, reject) => {
    waiting.set(approval.scriptId, resolve)
    signal?.addEventListener("abort", () => {
      waiting.delete(approval.scriptId)
      void browser.storage.session.remove(KEY)
      void portalTab().then((tab) => ask(tab.id, { type: "close-approval" })).catch(() => {})
      reject(new Error("The review was cancelled."))
    })
  })
  await reopenApproval()
  return decided
}

/** Shows the pending review again (e.g. after the teacher closed the dialog). */
export async function reopenApproval() {
  const approval = await pendingApproval()
  if (!approval) return
  const tab = await portalTab()
  await browser.tabs.update(tab.id, { active: true })
  await ask(tab.id, { type: "show-approval", approval })
}
