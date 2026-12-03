import type { SolverEffort, SolverModel } from "@repo/annotate"

/**
 * The teacher's settings, in `chrome.storage.local`. Only the side panel's
 * controls change them: the driver can read yolo mode and the solver model but
 * has no way to change either.
 */
const YOLO = "yolo-mode"

/** Yolo mode: approve clean grades without showing the review dialog. */
export async function yoloMode() {
  return (await browser.storage.local.get(YOLO))[YOLO] === true
}

export async function setYoloMode(on: boolean) {
  await browser.storage.local.set({ [YOLO]: on })
}

/** Calls `listener` with yolo mode now and whenever it changes. */
export function watchYoloMode(listener: (on: boolean) => void) {
  void yoloMode().then(listener)
  const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area === "local" && YOLO in changes) listener(changes[YOLO]!.newValue === true)
  }
  browser.storage.onChanged.addListener(onChanged)
  return () => browser.storage.onChanged.removeListener(onChanged)
}

const EARLY_SCRAPE = "early-portal-scrape"

/**
 * Early portal scrape (off unless set): after Submit & Next, the next script is read as soon as its
 * page answers, not when every image and style of the page has loaded. Still under trial, so it has
 * no control in the side panel: turn it on from the side panel's DevTools console with
 * `chrome.storage.local.set({ "early-portal-scrape": true })`.
 */
export async function earlyPortalScrape() {
  return (await browser.storage.local.get(EARLY_SCRAPE))[EARLY_SCRAPE] === true
}

/** The GPT models the solver can run on (the ChatGPT plan's Codex models), newest first. */
export const SOLVER_MODELS = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra", "gpt-6-luna"] as const
export const SOLVER_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly SolverEffort[]

/**
 * gpt-6.1-terra medium gave the same marks as gpt-6.2-sol low on 47 of the
 * last 50 scripts (2026-11-29), at about a third of the cost.
 */
export const DEFAULT_SOLVER: SolverModel = { via: "codex", id: "gpt-6.1-terra", effort: "medium" }

const SOLVER = "solver-model"

const asSolver = (value: unknown): SolverModel => {
  const v = value as Partial<SolverModel> | undefined
  return (SOLVER_MODELS as readonly string[]).includes(v?.id ?? "") && (SOLVER_EFFORTS as readonly string[]).includes(v?.effort ?? "")
    ? { via: "codex", id: v!.id!, effort: v!.effort! }
    : DEFAULT_SOLVER
}

/** The teacher's solver pick; read afresh for every script, so a change applies to the next one. */
export async function solverModel(): Promise<SolverModel> {
  return asSolver((await browser.storage.local.get(SOLVER))[SOLVER])
}

export async function setSolverModel(model: Pick<SolverModel, "id" | "effort">) {
  await browser.storage.local.set({ [SOLVER]: { via: "codex", ...model } })
}

/** Calls `listener` with the solver now and whenever it changes. */
export function watchSolverModel(listener: (model: SolverModel) => void) {
  void solverModel().then(listener)
  const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area === "local" && SOLVER in changes) listener(asSolver(changes[SOLVER]!.newValue))
  }
  browser.storage.onChanged.addListener(onChanged)
  return () => browser.storage.onChanged.removeListener(onChanged)
}
