import { finishSignIn, startSignIn } from "libfx/chatgpt"
import { useEffect, useRef, useState } from "react"

import { saveCredentials } from "@/lib/chatgpt-auth"

/** Where OpenAI's login ends (the Codex CLI's local callback). Nothing listens there; we catch the navigation. */
const CALLBACK = "http://localhost:1455/auth/callback"

type Step = { kind: "idle" } | { kind: "waiting" } | { kind: "error"; message: string }

/**
 * One-click ChatGPT sign-in. A web app needs the "Sign in with ChatGPT" helper
 * extension to catch OpenAI's localhost redirect; this extension can watch its
 * own sign-in tab, so it catches the redirect itself and closes the tab.
 */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "idle" })
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  async function begin() {
    stop.current?.()
    try {
      const signIn = await startSignIn()
      const tab = await browser.tabs.create({ url: signIn.url })
      setStep({ kind: "waiting" })

      const onUpdated = (tabId: number, change: { url?: string }) => {
        if (tabId !== tab.id || !change.url?.startsWith(CALLBACK)) return
        stop.current?.()
        void browser.tabs.remove(tabId)
        finishSignIn(signIn, change.url)
          .then(saveCredentials)
          .then(onSignedIn)
          .catch((error: unknown) => setStep({ kind: "error", message: error instanceof Error ? error.message : String(error) }))
      }
      const onRemoved = (tabId: number) => {
        if (tabId !== tab.id) return
        stop.current?.()
        setStep({ kind: "error", message: "The sign-in tab was closed before signing in finished." })
      }
      browser.tabs.onUpdated.addListener(onUpdated)
      browser.tabs.onRemoved.addListener(onRemoved)
      stop.current = () => {
        browser.tabs.onUpdated.removeListener(onUpdated)
        browser.tabs.onRemoved.removeListener(onRemoved)
        stop.current = null
      }
    } catch (error) {
      setStep({ kind: "error", message: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <div className="grid flex-1 place-items-center p-6">
      <div className="w-full max-w-xs space-y-4 text-center">
        <p className="text-neutral-200">Sign in with ChatGPT</p>
        <p className="text-neutral-500">Tutomation runs on your ChatGPT plan. The login stays in this browser.</p>
        {step.kind === "idle" && (
          <button type="button" onClick={() => void begin()} className="w-full rounded bg-neutral-100 px-3 py-2 font-medium text-neutral-950 hover:bg-white">
            Sign in
          </button>
        )}
        {step.kind === "waiting" && <p className="text-neutral-400">Finish signing in on the page that opened. It closes by itself.</p>}
        {step.kind === "error" && (
          <div className="space-y-3">
            <p className="text-red-400">{step.message}</p>
            <button type="button" onClick={() => void begin()} className="rounded border border-neutral-700 px-3 py-1 text-neutral-200 hover:bg-neutral-800">
              Try again
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
