import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"

import { activity } from "@/lib/activity"
import { reopenApproval, watchPending } from "@/lib/approval"
import { loadCredentials, signOut } from "@/lib/chatgpt-auth"
import { setYoloMode, watchYoloMode } from "@/lib/settings"

import { FxTerminal } from "./FxTerminal"
import { SignIn } from "./SignIn"
import "./style.css"

function App() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    void loadCredentials().then((c) => setSignedIn(c !== null))
  }, [])
  const [pending, setPending] = useState(false)
  const [reviewError, setReviewError] = useState<string | null>(null)
  useEffect(() => activity.subscribe(setBusy), [])
  useEffect(() => watchPending(setPending), [])
  const [yolo, setYolo] = useState(false)
  useEffect(() => watchYoloMode(setYolo), [])

  return (
    <main className="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-300">
      <header className="flex items-center justify-between border-b border-neutral-800 px-3 py-1.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 whitespace-nowrap font-medium text-neutral-200">{import.meta.env.DEV && <span className="text-amber-400">Dev: </span>}Tutomation</span>
          {busy && (
            <span role="status" className="min-w-0 truncate text-xs text-neutral-500" title={busy}>
              {busy}…
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-3">
          {pending && (
            <button
              type="button"
              title={reviewError ?? "Open the review waiting in the portal tab"}
              className="rounded bg-amber-400 px-2 py-0.5 text-xs font-medium text-neutral-950 hover:bg-amber-300"
              onClick={() => {
                setReviewError(null)
                reopenApproval().catch((error: unknown) => setReviewError(error instanceof Error ? error.message : String(error)))
              }}
            >
              Review pending
            </button>
          )}
          <label
            title="Yolo mode: grades the solver is confident about are submitted without the review dialog. Low-confidence or flagged grades still ask."
            className={`flex cursor-pointer items-center gap-1.5 text-xs ${yolo ? "font-medium text-red-400" : "text-neutral-500 hover:text-neutral-300"}`}
          >
            <input
              type="checkbox"
              className="accent-red-500"
              checked={yolo}
              onChange={(event) => void setYoloMode(event.target.checked)}
            />
            Yolo
          </label>
          {signedIn && (
            <button
              type="button"
              className="text-xs text-neutral-500 hover:text-neutral-300"
              onClick={() => void signOut().then(() => setSignedIn(false))}
            >
              Sign out
            </button>
          )}
        </span>
      </header>
      {yolo && (
        <p role="status" className="border-b border-red-900 bg-red-950/60 px-3 py-1 text-xs text-red-300">
          Yolo mode: confident grades are submitted to the portal without review.
        </p>
      )}
      {reviewError && <p className="border-b border-neutral-800 px-3 py-1 text-xs text-red-400">{reviewError}</p>}
      {signedIn === true && <FxTerminal />}
      {signedIn === false && <SignIn onSignedIn={() => setSignedIn(true)} />}
    </main>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
