import { afterEach, describe, expect, it, vi } from "vitest"

import { FakePortal, type PortalSetup, type TabTiming } from "../eval/fake-portal"

/**
 * The portal part of a grading cycle on the fake portal's timed tab, with the real waits of `lib/portal.ts`
 * (only page loads by URL, the reference photo and the solver are stood in for). Time is virtual.
 * Each safety case runs with the early portal scrape off and on: on may only change when the next
 * script is read, never what is sent or what the batch reports.
 */

const world = vi.hoisted(() => ({ portal: null as FakePortal | null, told: [] as string[], early: false }))
const fake = () => world.portal!

vi.mock("./portal", async (original) => ({
  ...(await original<typeof import("./portal")>()),
  goTo: async (_tab: number, url: string) => fake().goTo(url),
  photographReference: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), drawn: false }),
  download: (url: string) => fake().download(url),
}))
vi.mock("./runs", () => ({ keepRun: async () => {}, keepFailedRun: async () => {} }))
vi.mock("./solve", () => ({
  toBase64: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
  solveScript: async (input: { scriptId: string }) => ({
    result: await fake().solve(input.scriptId),
    annotated: [new Uint8Array([255, 216])],
    pages: [],
    seconds: 1,
    usage: null,
    trace: { exchanges: [], steps: [], images: [] },
  }),
}))
vi.mock("./settings", () => ({ yoloMode: async () => fake().setup.yolo === true, earlyPortalScrape: async () => world.early }))
vi.mock("./approval", () => ({ requestApproval: ({ scriptId }: { scriptId: string }) => fake().review(scriptId) }))
vi.mock("./log", () => ({ appendLog: async () => {}, readLog: async () => [] }))
vi.mock("./driver-link", () => ({ logDriver: () => {} }))
vi.mock("./driver-inbox", () => ({ driverBusy: () => () => {}, tellDriver: (text: string) => void world.told.push(text), forgetDriverMessages: () => {} }))

const scripts = ["fake-a", "fake-b", "fake-c"]
const categories = (solveMs: number) => [
  {
    examName: "Fake exam",
    course: "Fake course",
    flow: "saq" as const,
    entries: [
      { label: "Q1", subject: "Fake subject", scripts: scripts.map((id) => ({ id, solve: { marks: 1.5, delayMs: solveMs } })) },
      { label: "Q2", subject: "Fake subject", scripts: [{ id: "fake-x" }, { id: "fake-y" }] },
    ],
  },
]

/** A Chrome content script at document_idle starts up to 200 ms after DOMContentLoaded. */
const IDLE = 200

async function setup(early: boolean, options: Partial<PortalSetup> = {}, solveMs = 50) {
  vi.resetModules()
  vi.useFakeTimers({ now: new Date("2026-01-01T12:00:00Z") })
  const portal = new FakePortal({ categories: categories(solveMs), runningAt: "0/0", tabOnRunning: true, yolo: true, ...options, timing: { receiver: IDLE, ...options.timing } })
  world.portal = portal
  world.told = []
  world.early = early
  vi.stubGlobal("browser", portal.timedBrowser())
  vi.stubGlobal("localStorage", { getItem: () => null })
  const { createWorkspace } = await import("./workspace")
  const workspace = createWorkspace()
  /** Runs a command; a batch that outlasts its answer is followed to its report. */
  const run = async (command: string, limitMs = 120_000) => {
    let settled = false
    const told = world.told.length
    const result = Promise.resolve(workspace.exec({ command, signal: new AbortController().signal, timeoutMs: limitMs, cwd: "/tutomation", outputLimitBytes: 1 << 20 })).finally(() => (settled = true))
    for (let t = 0; !settled && t <= limitMs; t += 50) await vi.advanceTimersByTimeAsync(50)
    if (!settled) throw new Error(`Did not settle: ${command}. Requests: ${portal.requests.join(", ")}`)
    const { stdout, stderr } = await result
    if (!/\[tutomation\] message/.test(stdout) || !command.startsWith("batch")) return stdout + stderr
    for (let t = 0; world.told.length === told && t <= limitMs; t += 50) await vi.advanceTimersByTimeAsync(50)
    return world.told.slice(told).join("\n")
  }
  return { portal, run }
}

/** A report without its timings, to compare off with on. */
const untimed = (report: string) => report.replace(/ in \d+( min \d+)?s(, \d+s per script)?/, "")

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the portal cycle, early scrape off and on", () => {
  // Guesses at the live portal, not measurements of it: a normal and a slow day.
  const profiles: { name: string; timing: TabTiming }[] = [
    { name: "normal", timing: { post: 650, dom: 250, assets: 1_600, image: 1_300, running: 200, gate: 5_000 } },
    { name: "slow", timing: { post: 1_300, dom: 600, assets: 3_800, image: 2_100, running: 400, gate: 5_000 } },
  ]
  for (const { name, timing } of profiles) {
    it(`reads the next script before the page's assets finish (${name})`, async () => {
      const measure = async (early: boolean) => {
        const { portal, run } = await setup(early, { timing }, 6_000)
        const report = await run("batch 3")
        expect(report).toContain("3 of 3 submitted")
        expect(portal.posts.map((post) => post.id)).toEqual(scripts)
        expect(portal.released).toBe(0)
        const [a, b, c] = portal.posts.map((post) => post.at) as [number, number, number]
        // The first submit's next page: when its images started downloading, and when it finished loading.
        const nextImages = portal.downloads[1]!.at
        const loaded = portal.loads[0]!.at
        return { cycleMs: [b - a, c - b], submitToNextImagesMs: nextImages - a, nextImagesBeforeFullLoadMs: loaded - nextImages, report: untimed(report) }
      }
      const off = await measure(false)
      const on = await measure(true)
      const saved = off.cycleMs.map((ms, i) => ms - on.cycleMs[i]!)
      console.info(JSON.stringify({ profile: name, timing, off: { ...off, report: undefined }, on: { ...on, report: undefined }, savedPerCycleMs: saved }))
      expect(on.report).toBe(off.report)
      expect(off.nextImagesBeforeFullLoadMs).toBeLessThanOrEqual(0)
      expect(on.nextImagesBeforeFullLoadMs).toBeGreaterThan(0)
      // Saved: the assets, less the content script's start, one poll, and the early submit's own running check.
      for (const ms of saved) expect(ms).toBeGreaterThanOrEqual(timing.assets! - IDLE - 100 - timing.running!)
    }, 30_000)
  }

  const cases: { name: string; options: Partial<PortalSetup>; expect: RegExp; posts: string[] }[] = [
    { name: "a missing receipt (never sent again, and the batch goes on)", options: { unconfirmed: [scripts[0]!] }, expect: /2 of 2 submitted[\s\S]*NOT CONFIRMED[^\n]*fake-a/, posts: scripts },
    { name: "a login page after the submit", options: { loginOnSubmit: true }, expect: /STOP:.*login page/, posts: [scripts[0]!] },
    { name: "a stale page (the tab shows a script the account does not run)", options: { runningAt: undefined, tabOnRunning: undefined, staleTab: "0/0" }, expect: /STOP:/, posts: [] },
  ]
  for (const { name, options, expect: says, posts } of cases) {
    it(`gives the same report and sends the same scripts on ${name}`, async () => {
      const results = []
      for (const early of [false, true]) {
        const { portal, run } = await setup(early, { ...options, timing: { post: 300, dom: 100, assets: 800, gate: 1_000 } })
        const report = await run("batch 2")
        results.push({ report: untimed(report), posts: portal.posts.map((post) => post.id) })
      }
      const [off, on] = results as [(typeof results)[0], (typeof results)[0]]
      expect(off.report).toMatch(says)
      expect(on).toEqual(off)
      expect(on.posts).toEqual(posts)
    })
  }

  it.each([false, true])("moves on to the script the teacher switches the tab to during the solve (early %s)", async (early) => {
    const { portal, run } = await setup(early, { timing: { post: 300, dom: 100, assets: 800, gate: 1_000 } }, 6_000)
    const done = run("batch 2")
    // The first submit goes at about 6 s; the next script is being solved 4 s later, either way.
    setTimeout(() => portal.switchTab(0, 1), 10_000)
    const report = await done
    expect(report).toContain("2 of 2 submitted")
    expect(report).not.toMatch(/STOP:/)
    expect(portal.posts.map((post) => post.id)).toEqual([scripts[0], scripts[1]])
  })

  it("passes on why the portal will not list a category's questions, instead of an empty list", async () => {
    const said = /students review request/
    const { portal, run } = await setup(false, { runningAt: undefined, tabOnRunning: undefined, listRefusal: "Error! Please complete your students review request." })
    await run("navigate")
    const listed = await run("navigate 1")
    expect(listed).toMatch(said)
    expect(listed).not.toMatch(/No questions pending/)
    expect(await run("batch 2 1 Q1")).toMatch(said)
    expect(portal.posts).toEqual([])
  })

  it.each([
    ["the second load of the page", { slowOpen: 3_000 }],
    ["the page the tab was on before", { slowOpen: 3_000, slowOpenOld: true }],
  ] as const)("a script the Start opened is graded, not called another one running, while the tab still shows %s", async (_name, options) => {
    const { portal, run } = await setup(false, { runningAt: undefined, tabOnRunning: undefined, yolo: false, ...options })
    const graded = await run("grade 1 Q1")
    expect(graded).toContain(scripts[0])
    expect(graded).not.toMatch(/Another script is running/)
    expect(portal.opened).toEqual([scripts[0]])
    expect(portal.posts).toEqual([])
  })

  it.each([false, true])("the last script of a question is confirmed by the portal saying the question is done (early %s)", async (early) => {
    const { portal, run } = await setup(early, { timing: { post: 300, dom: 100, assets: 800 } })
    const report = await run("batch 5")
    expect(report).toMatch(/3 of 5 submitted/)
    expect(report).not.toMatch(/NOT CONFIRMED|did not open a script/)
    expect(report).toMatch(/nothing more pending/)
    expect(portal.posts.map((post) => post.id)).toEqual(scripts)
  })

  it.each([false, true])("a tab that stops answering during the solve is loaded afresh, and the batch goes on (early %s)", async (early) => {
    const { portal, run } = await setup(early, { timing: { post: 300, dom: 100, assets: 800 } }, 6_000)
    const done = run("navigate").then(() => run("navigate 1")).then(() => run("batch 2"))
    setTimeout(() => portal.goSilent(), 3_000)
    const report = await done
    expect(report).toContain("2 of 2 submitted")
    expect(report).not.toMatch(/STOP:|Passed over/)
    expect(portal.posts.map((post) => post.id)).toEqual([scripts[0], scripts[1]])
  })

  it.each([false, true])("a running check the network drops before the submit does not end the batch (early %s)", async (early) => {
    const { portal, run } = await setup(early, { timing: { post: 300, dom: 100, assets: 800 } }, 6_000)
    const done = run("navigate").then(() => run("navigate 1")).then(() => run("batch 2"))
    // During the first solve: the submit's own check of the script is the one dropped.
    setTimeout(() => portal.dropRunningChecks(1), 3_000)
    const report = await done
    expect(report).toContain("2 of 2 submitted")
    expect(report).not.toMatch(/STOP:|Passed over/)
    expect(portal.posts.map((post) => post.id)).toEqual([scripts[0], scripts[1]])
  })

  it("a standalone submit the portal does not confirm is never sent again, and does not stop", async () => {
    for (const early of [false, true]) {
      const { portal, run } = await setup(early, { yolo: false, unconfirmed: [scripts[0]!], timing: { post: 300, dom: 100, assets: 800 } })
      expect(await run("grade")).toContain(scripts[0])
      expect(await run("submit")).toMatch(/^NOT CONFIRMED:.*did not confirm/)
      // It was let go, as still open after a submit the portal did not take: there is nothing to send again.
      expect(await run("submit")).toMatch(/already sent|Nothing to submit/)
      expect(portal.posts.map((post) => post.id)).toEqual([scripts[0]])
    }
  })

  it("early: the content script refuses to send once the account no longer runs the script", async () => {
    const { portal, run } = await setup(true, { timing: { gate: 5_000, running: 200 } })
    // The account loses the script while the page's 5-second gate runs.
    setTimeout(() => (portal.running = null), 1_000)
    const report = await run("batch 1")
    expect(report).toMatch(/NOT CONFIRMED[^\n]*fake-a/)
    // The script it lost is never sent; the batch opens the question again and grades the next one.
    expect(portal.posts.map((post) => post.id)).toEqual([scripts[1]])
  })

  it("early: the content script refuses to send when the running check does not name the script", async () => {
    const { portal, run } = await setup(true, { partialRunning: true, timing: { gate: 1_000 } })
    // Every send is refused: each script is let go in turn, until the question hands back one it let go.
    const report = await run("batch 1", 900_000)
    expect(report).toMatch(/0 of 1 submitted[\s\S]*NOT CONFIRMED[\s\S]*grade a different question/)
    expect(portal.posts).toHaveLength(0)
  })

  it("early: the submit waits out the page's gate, counted from when its content script started", async () => {
    const { portal, run } = await setup(true, { timing: { post: 300, dom: 100, assets: 3_000, gate: 5_000 } }, 50)
    expect(await run("batch 2")).toContain("2 of 2 submitted")
    const [a, b] = portal.posts.map((post) => post.at) as [number, number]
    // The next page's content script starts post + dom + IDLE after the 50 ms native submit delay.
    expect(b - a).toBeGreaterThanOrEqual(50 + 300 + 100 + IDLE + 5_000)
  })
})
