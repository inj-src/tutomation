/**
 * Which model the solver runs on, and through what. Shared by the extension
 * and the prototype so both build the agent the same way.
 *
 * - `codex`: OpenAI models on the teacher's ChatGPT plan (libfx's own provider).
 * - `cliproxy`: the local CLI proxy (CLIProxyAPI on this machine), an OpenAI
 *   Chat Completions server in front of Gemini and others. libfx sends no
 *   reasoning effort to such servers, so the level goes in the model name the
 *   way the proxy reads it: `gemini-4-hydrogen(high)`.
 */
export type SolverEffort = "low" | "medium" | "high" | "xhigh"

export interface SolverModel {
  via: "codex" | "cliproxy"
  id: string
  effort: SolverEffort
}

export const CLIPROXY = { name: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1" } as const

/** `gpt-6.1-sol:low` (Codex) or `cliproxy/gemini-4-hydrogen:high`. */
export function parseSolverModel(spec: string): SolverModel {
  const [path, effort = "high"] = spec.trim().split(":")
  const [via, id] = path!.includes("/") ? path!.split("/", 2) : ["codex", path]
  if (via !== "codex" && via !== "cliproxy") throw new Error(`Unknown solver route "${via}" in "${spec}": use codex or cliproxy.`)
  return { via, id: id!, effort: effort as SolverEffort }
}

/** A short name for logs and output folders. */
export const solverModelName = (m: SolverModel) => `${m.via === "codex" ? "" : `${m.via}-`}${m.id}-${m.effort}`

export interface SolverAuth<C> {
  /** The ChatGPT plan's credentials, for `codex`. */
  codex: { credentials: () => C | Promise<C>; onCredentials: (credentials: C) => void | Promise<void> }
  /** The proxy's client key, for `cliproxy`. */
  cliproxyKey: () => string | Promise<string>
}

/** The provider and model options for libfx's `createFxAgent`. */
export function solverProvider<C>(model: SolverModel, auth: SolverAuth<C>) {
  if (model.via === "codex") {
    return {
      provider: "codex" as const,
      credentials: auth.codex.credentials,
      onCredentials: auth.codex.onCredentials,
      model: { id: model.id, effort: model.effort },
    }
  }
  const id = `${model.id}(${model.effort})`
  return {
    provider: { name: CLIPROXY.name, baseUrl: CLIPROXY.baseUrl, models: { [id]: { supportsToolUse: true, supportsVision: true } } },
    credentials: async () => ({ apiKey: await auth.cliproxyKey() }),
    model: id,
  }
}
