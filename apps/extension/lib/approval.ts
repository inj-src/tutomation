import type { Approval, Decision, DecisionMessage } from "./messages"
import { ask } from "./portal"

/**
 * The one review waiting for the teacher. Kept in `chrome.storage.session`
 * so closing the dialog (or the panel's re-render) loses nothing; the side
 * panel's header button reopens it. The review belongs to the tab its script
 * is open in: it follows that tab's reloads and ends if the tab moves on.
 */
const KEY = "pending-approval"

interface Waiting {
  tabId: number
  resolve: (decision: Decision) => void
}

const waiting = new Map<string, Waiting>()

// A review left over from an earlier side panel has nobody waiting for it: its buttons would do nothing.
void browser.storage.session.remove(KEY)

browser.runtime.onMessage.addListener((message: DecisionMessage) => {
  if (message?.type !== "approval-decision") return
  const entry = waiting.get(message.scriptId)
  if (!entry) return
  waiting.delete(message.scriptId)
  void browser.storage.session.remove(KEY)
  entry.resolve(message.decision)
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

/**
 * Shows the review in the Udvash tab `tabId` and waits for the teacher's
 * decision. If the tab reloads and still shows the script, the review is shown
 * again; if it moves to another page or closes, the review ends with an error
 * and nothing is decided.
 */
export async function requestApproval(approval: Approval, tabId: number, signal?: AbortSignal): Promise<Decision> {
  await browser.storage.session.set({ [KEY]: approval })
  const decided = new Promise<Decision>((resolve, reject) => {
    let reloading = false
    const end = () => {
      waiting.delete(approval.scriptId)
      browser.tabs.onUpdated.removeListener(onUpdated)
      browser.tabs.onRemoved.removeListener(onRemoved)
      void browser.storage.session.remove(KEY)
    }
    const fail = (why: string) => {
      end()
      reject(new Error(why))
    }
    const onUpdated = (id: number, change: { status?: string }) => {
      if (id !== tabId) return
      if (change.status === "loading") reloading = true
      if (change.status !== "complete" || !reloading) return
      reloading = false
      ask(tabId, { type: "read-evaluation", includeReference: false }).then(
        (shown) =>
          shown.id === approval.scriptId
            ? void ask(tabId, { type: "show-approval", approval }).catch(() => {})
            : fail(`The portal tab moved on to script ${shown.id} while the review of script ${approval.scriptId} was open; nothing was sent.`),
        () => fail(`The portal tab left script ${approval.scriptId} while its review was open; nothing was sent.`),
      )
    }
    const onRemoved = (id: number) => id === tabId && fail(`The portal tab was closed while the review of script ${approval.scriptId} was open; nothing was sent.`)
    browser.tabs.onUpdated.addListener(onUpdated)
    browser.tabs.onRemoved.addListener(onRemoved)
    waiting.set(approval.scriptId, {
      tabId,
      resolve: (decision) => {
        end()
        resolve(decision)
      },
    })
    signal?.addEventListener("abort", () => {
      void ask(tabId, { type: "close-approval" }).catch(() => {})
      fail("The review was cancelled.")
    })
  })
  await showIn(tabId, approval)
  return decided
}

async function showIn(tabId: number, approval: Approval) {
  await browser.tabs.update(tabId, { active: true })
  await ask(tabId, { type: "show-approval", approval })
}

/** Shows the pending review again (e.g. after the teacher closed the dialog). */
export async function reopenApproval() {
  const approval = await pendingApproval()
  if (!approval) return
  const entry = waiting.get(approval.scriptId)
  if (!entry) {
    await browser.storage.session.remove(KEY)
    throw new Error("That review is no longer waiting (the side panel was reloaded). Ask the driver to run `submit` again.")
  }
  await showIn(entry.tabId, approval)
}
