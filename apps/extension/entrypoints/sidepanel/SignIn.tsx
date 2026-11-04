import {
  finishSignIn,
  pollDeviceSignIn,
  startDeviceSignIn,
  startSignIn,
  type ChatgptDeviceSignIn,
  type ChatgptSignIn,
} from "libfx/chatgpt"
import { useEffect, useState } from "react"

import { saveCredentials } from "@/lib/chatgpt-auth"

type Step =
  | { kind: "idle" }
  | { kind: "device"; device: ChatgptDeviceSignIn }
  | { kind: "paste"; signIn: ChatgptSignIn }
  | { kind: "error"; message: string }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

/** Shown once, when there is no ChatGPT login yet. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "idle" })
  const [address, setAddress] = useState("")

  async function begin() {
    try {
      const device = await startDeviceSignIn()
      setStep({ kind: "device", device })
      void browser.tabs.create({ url: device.verificationUrl })
    } catch (error) {
      if (codeOf(error) !== "LIBFX_CHATGPT_DEVICE_CODE_UNAVAILABLE") return setStep({ kind: "error", message: errorText(error) })
      // This account does not allow device codes: sign in on OpenAI's site and paste back the address.
      const signIn = await startSignIn()
      setStep({ kind: "paste", signIn })
      void browser.tabs.create({ url: signIn.url })
    }
  }

  useEffect(() => {
    if (step.kind !== "device") return
    let stopped = false
    const { device } = step
    const poll = async () => {
      while (!stopped && Date.now() < device.expiresAt) {
        try {
          const credentials = await pollDeviceSignIn(device)
          if (credentials) {
            await saveCredentials(credentials)
            return onSignedIn()
          }
        } catch (error) {
          return setStep({ kind: "error", message: errorText(error) })
        }
        await new Promise((r) => setTimeout(r, device.intervalMs))
      }
      if (!stopped) setStep({ kind: "error", message: "The code expired. Start again." })
    }
    void poll()
    return () => {
      stopped = true
    }
  }, [step, onSignedIn])

  async function finish() {
    if (step.kind !== "paste") return
    try {
      await saveCredentials(await finishSignIn(step.signIn, address))
      onSignedIn()
    } catch (error) {
      setStep({ kind: "error", message: errorText(error) })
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

        {step.kind === "device" && (
          <div className="space-y-2">
            <p className="text-neutral-400">Enter this code on the page that opened:</p>
            <p className="font-mono text-2xl tracking-widest text-neutral-100">{step.device.userCode}</p>
            <p className="text-neutral-600">Waiting for approval…</p>
          </div>
        )}

        {step.kind === "paste" && (
          <div className="space-y-2 text-left">
            <p className="text-neutral-400">After signing in, the page goes to a localhost address that does not load. Copy that address here:</p>
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="http://localhost:1455/auth/callback?code=…"
              className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5 font-mono text-xs text-neutral-200"
            />
            <button type="button" onClick={() => void finish()} disabled={!address} className="w-full rounded bg-neutral-100 px-3 py-2 font-medium text-neutral-950 disabled:opacity-40">
              Continue
            </button>
          </div>
        )}

        {step.kind === "error" && (
          <div className="space-y-3">
            <p className="text-red-400">{step.message}</p>
            <button type="button" onClick={() => setStep({ kind: "idle" })} className="rounded border border-neutral-700 px-3 py-1 text-neutral-200 hover:bg-neutral-800">
              Try again
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
