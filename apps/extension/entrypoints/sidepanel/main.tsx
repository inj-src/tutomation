import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"

import { activity } from "@/lib/activity"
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
  useEffect(() => activity.subscribe(setBusy), [])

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
        {/* The "pending approval" button joins here in step 7. */}
        {signedIn && (
          <button
            type="button"
            className="text-xs text-neutral-500 hover:text-neutral-300"
            onClick={() => void signOut().then(() => setSignedIn(false))}
          >
            Sign out
          </button>
        )}
      </header>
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
