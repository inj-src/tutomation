import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"

import { activity } from "@/lib/activity"
import { reopenApproval, watchPending } from "@/lib/approval"
import { loadCredentials, signOut } from "@/lib/chatgpt-auth"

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

  return (
    <main className="flex h-dvh flex-col bg-neutral-950 text-sm text-neutral-300">
      <header className="flex items-center justify-between border-b border-neutral-800 px-3 py-1.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="font-medium text-neutral-200">Tutomation</span>
          {busy && (
            <span role="status" className="truncate text-xs text-neutral-500">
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
