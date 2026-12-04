/**
 * Driver navigation eval: the real driver instructions (AGENTS.md) and the
 * real workspace commands (`lib/commands.ts`), on the driver's model, against
 * a scripted portal (`fake-portal.ts`). Nothing reaches Udvash.
 *
 *   pnpm --filter extension eval:driver
 *   DRIVER_MODELS=gpt-6.2-sol:low,gpt-6-luna:low REPEATS=3 ONLY=login,resolve pnpm --filter extension eval:driver
 *
 * `eval:driver` runs `eval/parallel.mjs`, which starts several of these in
 * parallel (`SHARD=k/n`, each its own process, so the commands' module state
 * never mixes) and merges their reports. `eval:driver:serial` runs one.
 *
 * Writes runs/driver-eval/<time>/{report.md,report.json,<model>/<scenario>-<n>.md}.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createFxAgent } from "libfx/node"
import { afterAll, describe, expect, it, vi } from "vitest"

import { loadCodexCredentials, saveCodexCredentials } from "../../../packages/annotate/scripts/codex-auth"
import { FakePortal } from "./fake-portal"
import { scenarios, type Run, type Scenario } from "./scenarios"

// --- the fakes: the tab, the solver, the review dialog, the inbox ---------------------------------

const world = vi.hoisted(() => ({ portal: null as FakePortal | null, inbox: [] as string[], inflight: 0 }))
const fake = () => world.portal!
const track = async <T>(work: Promise<T>) => {
  world.inflight++
  try {
    return await work
  } finally {
    world.inflight--
  }
}

vi.mock("../lib/portal", () => ({
  PORTAL: "https://teacher.udvash-unmesh.com",
  portalTab: async () => ({ id: 1 }),
  ask: async (_tab: number, request: never) => fake().handle(request),
  goTo: async (_tab: number, url: string) => fake().goTo(url),
  // A submit or Exit navigates the tab: the fake does it at once.
  whileNavigating: async (_tab: number, start: () => Promise<unknown>) => {
    await start()
    return fake().url
  },
  photographReference: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), drawn: false }),
  download: async () => ({ bytes: new Uint8Array([255, 216]), mimeType: "image/jpeg" }),
}))
// Runs are kept in IndexedDB in the browser; Node has none.
vi.mock("../lib/runs", () => ({ keepRun: async () => {} }))
vi.mock("../lib/solve", () => ({
  toBase64: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
  solveScript: async (input: { scriptId: string; note?: string }) => ({
    result: await track(fake().solve(input.scriptId, input.note)),
    annotated: [new Uint8Array([255, 216])],
    pages: [],
    seconds: 1,
    usage: null,
  }),
}))
// The early portal scrape stays off: the fake tab here navigates at once, so it would change nothing.
vi.mock("../lib/settings", () => ({ yoloMode: async () => fake().setup.yolo === true, earlyPortalScrape: async () => false }))
vi.mock("../lib/approval", () => ({ requestApproval: async (approval: { scriptId: string }) => track(fake().review(approval.scriptId)) }))
vi.mock("../lib/log", () => {
  const log: unknown[] = []
  return { appendLog: async (entry: unknown) => void log.push(entry), readLog: async (n: number) => log.slice(-n) }
})
vi.mock("../lib/driver-link", () => ({ logDriver: () => {}, pollNudges: () => () => {} }))
vi.mock("../lib/driver-inbox", () => ({
  tellDriver: (text: string) => world.inbox.push(`[tutomation] ${text.replace(/\s*\n+\s*/g, " ").trim()}`),
  driverBusy: () => () => {},
  forgetDriverMessages: () => void (world.inbox.length = 0),
  attachDriver: () => {},
}))

Object.assign(globalThis, {
  browser: { tabs: { query: async () => [{ url: fake().url, title: "Udvash Teacher Panel" }] } },
  localStorage: { getItem: () => null },
})

// --- settings ---------------------------------------------------------------------------------------

const MODELS = (process.env.DRIVER_MODELS ?? "gpt-6.1-terra:low").split(",").map((spec) => {
  const [id, effort = "low"] = spec.trim().split(":")
  return { id: id!, effort: effort as "low" | "medium" | "high" }
})
const REPEATS = Number(process.env.REPEATS ?? 2)
const ONLY = process.env.ONLY?.split(",")
/** fx gives each command 30 s; the eval uses less so late results arrive quickly. Solves over ~5 s go late. */
const COMMAND_TIMEOUT_MS = 8_000
const MAX_TURNS = 8
const MAX_COMMANDS = 30
const OUT = process.env.EVAL_OUT ?? resolve(import.meta.dirname, "../../../runs/driver-eval", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19))
/** `k/n`: run every n-th case starting at k (0-based), for `parallel.mjs`. */
const [SHARD_K, SHARD_N] = (process.env.SHARD ?? "0/1").split("/").map(Number) as [number, number]

/** What fx's terminal tells the model before AGENTS.md (paraphrased: the eval uses createFxAgent, not the TUI). */
const PREAMBLE = `You are fx, an agent running in a terminal in the Tutomation side panel of the teacher's browser.
Use the shell tool to run commands in the workspace. Keep replies to the teacher short.
The workspace's AGENTS.md follows; follow it.`

// --- one run ----------------------------------------------------------------------------------------

interface Outcome {
  model: string
  scenario: string
  repeat: number
  checks: Record<string, boolean>
  passed: boolean
  seconds: number
  turns: number
  commands: number
  failedCommands: number
  tokens: { input: number; output: number }
  error?: string
  transcript: string
}

const until = async (done: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
}

async function runScenario(scenario: Scenario, model: (typeof MODELS)[number], repeat: number): Promise<Outcome> {
  vi.resetModules()
  world.portal = new FakePortal(scenario.setup())
  world.inbox = []
  world.inflight = 0
  const { createWorkspace } = await import("../lib/workspace")
  const workspace = createWorkspace()
  const agentsMd = String(await workspace.readFile!({ path: "/tutomation/AGENTS.md", signal: new AbortController().signal }))

  const run: Run = { commands: [], outputs: [], exits: [], turnOf: [], replies: [], messages: [], portal: fake() }
  const log: string[] = [`# ${scenario.name} (${model.id} ${model.effort}, run ${repeat})\n\n${scenario.what}\n`]
  let turn = 0
  const shell = {
    name: "shell",
    description: "Runs a shell command in the workspace. Returns stdout, stderr and the exit code.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
    idempotent: false,
    execute: async ({ command }: { command: string }, context: { signal: AbortSignal }) => {
      if (run.commands.length >= MAX_COMMANDS) return "Command limit reached for this eval run."
      run.commands.push(command)
      run.turnOf.push(turn)
      const result = await workspace.exec({ command, cwd: "/tutomation", signal: context.signal, timeoutMs: COMMAND_TIMEOUT_MS, outputLimitBytes: 1 << 20 })
      const output = `${result.stdout}${result.stderr}`
      run.outputs.push(output)
      run.exits.push(result.exitCode)
      log.push(`\n\`$ ${command}\` → exit ${result.exitCode}\n\n\`\`\`\n${output.trim()}\n\`\`\`\n`)
      return `${output}${result.exitCode ? `\n(exit code ${result.exitCode})` : ""}`
    },
  }

  const agent = createFxAgent({
    name: `driver-eval.${model.id}.${scenario.name}.${repeat}`.replace(/[^\w.-]/g, "-").slice(0, 64),
    provider: "codex",
    credentials: loadCodexCredentials,
    onCredentials: saveCodexCredentials,
    model: { id: model.id, effort: model.effort },
    instructions: [PREAMBLE, agentsMd],
    tools: [shell],
  })
  const session = agent.session()
  const started = Date.now()
  const tokens = { input: 0, output: 0 }
  let error: string | undefined
  try {
    let message: string | null = scenario.prompt
    for (; message && turn < MAX_TURNS; turn++) {
      run.messages.push(message)
      log.push(`\n## ${message.startsWith("[tutomation]") ? "Extension" : "Teacher"}: ${message}\n`)
      let text = ""
      const stream = session.prompt(message)
      for await (const event of stream) if (event.type === "text_delta") text += event.delta
      const result = await stream.result
      const usage = result.usage as { inputTokens?: number; outputTokens?: number } | undefined
      tokens.input += usage?.inputTokens ?? 0
      tokens.output += usage?.outputTokens ?? 0
      if (result.stopReason === "error") throw new Error(result.error?.message ?? "turn failed")
      run.replies.push(text.trim())
      log.push(`\n**Driver:** ${text.trim()}\n`)
      // A long job reports back as a [tutomation] message once the driver is idle.
      await until(() => world.inflight === 0, 30_000)
      await new Promise((r) => setTimeout(r, 200))
      message = world.inbox.shift() ?? scenario.teacher?.(run, turn) ?? null
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    log.push(`\n**ERROR:** ${error}\n`)
  } finally {
    await agent.close()
  }

  const checks = error ? { "finished without error": false } : scenario.checks(run)
  log.push(`\n## Checks\n\n${Object.entries(checks).map(([k, v]) => `- ${v ? "✓" : "✗"} ${k}`).join("\n")}\n`)
  return {
    model: `${model.id}:${model.effort}`,
    scenario: scenario.name,
    repeat,
    checks,
    passed: Object.values(checks).every(Boolean),
    seconds: Math.round((Date.now() - started) / 100) / 10,
    turns: run.messages.length,
    commands: run.commands.length,
    failedCommands: run.exits.filter((e) => e !== 0).length,
    tokens,
    error,
    transcript: log.join(""),
  }
}

// --- the suite --------------------------------------------------------------------------------------

const outcomes: Outcome[] = []
const picked = scenarios.filter((s) => !ONLY || ONLY.includes(s.name))

const cases = MODELS.flatMap((model) => picked.flatMap((scenario) => Array.from({ length: REPEATS }, (_, i) => ({ model, scenario, repeat: i + 1 }))))

describe("driver navigation", () => {
  for (const [i, { model, scenario, repeat }] of cases.entries()) {
    if (i % SHARD_N !== SHARD_K) continue
    it(`${model.id}:${model.effort} ${scenario.name} #${repeat}`, { timeout: 240_000 }, async () => {
      const outcome = await runScenario(scenario, model, repeat)
      outcomes.push(outcome)
      const dir = join(OUT, `${model.id}-${model.effort}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${scenario.name}-${repeat}.md`), outcome.transcript)
      // Failures are findings, not test errors: the report has them. Only a crash fails the test.
      expect(outcome.error).toBeUndefined()
    })
  }
})

afterAll(async () => {
  if (!outcomes.length) return
  await mkdir(OUT, { recursive: true })
  const rows = outcomes.map(({ transcript: _t, ...o }) => o)
  // A shard leaves its rows for `parallel.mjs` to merge.
  if (process.env.SHARD) return void (await writeFile(join(OUT, `report.shard-${SHARD_K}.json`), JSON.stringify(rows, null, 2)))
  await writeFile(join(OUT, "report.json"), JSON.stringify(rows, null, 2))
  const lines = [`# Driver eval ${new Date().toISOString()}`, "", "| model | scenario | pass | failed checks | turns | cmds | failed cmds | s | in/out tokens |", "|---|---|---|---|---|---|---|---|---|"]
  for (const o of rows) {
    const failed = Object.entries(o.checks).filter(([, v]) => !v).map(([k]) => k).join("; ")
    lines.push(`| ${o.model} | ${o.scenario} #${o.repeat} | ${o.passed ? "✓" : "✗"} | ${failed} | ${o.turns} | ${o.commands} | ${o.failedCommands} | ${o.seconds} | ${o.tokens.input}/${o.tokens.output} |`)
  }
  await writeFile(join(OUT, "report.md"), `${lines.join("\n")}\n`)
  console.log(`\nDriver eval report: ${join(OUT, "report.md")}`)
})
