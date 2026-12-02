import { FitAddon } from "@xterm/addon-fit"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import wasmUrl from "@fx/terminal.wasm?url"
import { createFxTerminal, supportsJspi, xtermAdapter, type FxTerminal as FxRuntime } from "libfx/browser"
import { useEffect, useRef, useState } from "react"

import { codexFetch, DRIVER_MODEL as PINNED } from "@/lib/codex-bridge"
import { attachDriver, nudgeDriver } from "@/lib/driver-inbox"
import { pollNudges } from "@/lib/driver-link"
import { sendDecisionLog, sendDriverCallLog } from "@/lib/log"
import { terminalStorage } from "@/lib/terminal-storage"
import { createWorkspace } from "@/lib/workspace"

/** What fx shows as the driver's model; the bridge runs every request on this one anyway. */
const DRIVER_MODEL = `openai/${PINNED.id}`

type Status = { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string }

/**
 * The real fx terminal, running in this page through WebAssembly. Its model
 * calls go through `codexFetch` to the teacher's ChatGPT plan.
 */
export function FxTerminal() {
  const container = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status>({ kind: "loading" })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const element = container.current
    if (!element) return
    if (!supportsJspi()) {
      setStatus({ kind: "error", message: "This browser lacks WebAssembly JSPI. Update Chrome." })
      return
    }
    let disposed = false
    let runtime: FxRuntime | null = null
    let stopNudges = () => {}
    const terminal = new Terminal({
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 13,
      cursorBlink: true,
      theme: { background: "#0a0a0a" },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(element)
    const resize = () => {
      fit.fit()
      runtime?.resize()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    resize()
    setStatus({ kind: "loading" })

    async function start() {
      const sessions = await terminalStorage.sessionStore.list()
      runtime = await createFxTerminal({
        ...terminalStorage,
        wasm: wasmUrl,
        terminal: xtermAdapter(terminal),
        args: sessions.length ? ["--resume", "last"] : [],
        // fx's Wasm terminal only speaks AI Gateway; the key is a placeholder the bridge never sends.
        env: { FX_THEME: "dark", FX_PROVIDER: "gateway", FX_MODEL: DRIVER_MODEL, AI_GATEWAY_API_KEY: "chatgpt-oauth" },
        fetch: codexFetch,
        workspace: createWorkspace(),
        openUrl: (url) => {
          void browser.tabs.create({ url })
          return true
        },
      })
      if (disposed) {
        runtime.abort()
        return
      }
      await runtime.interactive
      if (disposed) return
      resize()
      // Results of long jobs reach the driver as messages typed into the terminal.
      const live = runtime
      attachDriver((data) => live.write(data))
      // Dev build: a local watcher can nudge a stalled batch (see lib/driver-link.ts).
      stopNudges = pollNudges(nudgeDriver)
      // Dev build: the decision log so far goes to the training dataset (dev/runs-server.ts).
      void sendDecisionLog()
      void sendDriverCallLog()
      setStatus({ kind: "ready" })
      terminal.focus()
      const code = await runtime.exited
      if (!disposed) throw new Error(`fx exited (code ${code}).`)
    }
    start().catch((error: unknown) => {
      if (disposed) return
      runtime?.abort()
      setStatus({ kind: "error", message: error instanceof Error ? error.message : String(error) })
    })

    return () => {
      disposed = true
      attachDriver(null)
      stopNudges()
      observer.disconnect()
      runtime?.abort()
      terminal.dispose()
    }
  }, [attempt])

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={container} className="absolute inset-0 p-2" aria-label="fx terminal" />
      {status.kind === "loading" && (
        <div role="status" className="absolute inset-0 grid place-items-center bg-neutral-950 text-neutral-500">
          Starting fx…
        </div>
      )}
      {status.kind === "error" && (
        <div role="alert" className="absolute inset-0 grid place-items-center bg-neutral-950 p-6 text-center">
          <div className="space-y-3">
            <p className="text-red-400">{status.message}</p>
            <button
              type="button"
              className="rounded border border-neutral-700 px-3 py-1 text-neutral-200 hover:bg-neutral-800"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Restart
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
