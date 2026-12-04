/**
 * A scripted stand-in for the Udvash tab, the solver and the teacher's review,
 * so the driver can be evaluated without touching the live portal. It answers
 * the same requests the content script does (`lib/messages.ts`) and keeps the
 * portal's rules: one running script per account, the next pending script of
 * an entry is handed out on open, a skipped script can come back, and "Submit &
 * Next" opens (and locks) the next script of the same question at once.
 * Like the live portal, its "switch without completing" call frees the account
 * but leaves the tab showing the script, which then only looks open, and the
 * running check names the question and student (`partialRunning` gives the
 * old reading of it, which had only exam, subject and set).
 */
import type { Category, Decision, Entry, Evaluation, Flow, Replies, Request } from "../lib/messages"
import { entryKey, listRefusal } from "../lib/messages"

export interface FakeScript {
  id: string
  /** What the solver returns for it. */
  solve?: { marks: number; confidence?: number; flags?: string[]; summary?: string; delayMs?: number }
  /** What the teacher clicks in the review dialog. */
  review?: { action: Decision["action"]; delayMs?: number; meanwhile?: "let-go" }
}

export interface FakeEntry {
  /** As the portal shows it, e.g. `U2-Q16`. */
  label: string
  version?: "English" | "Bangla"
  subject: string
  scripts: FakeScript[]
  maxMarks?: number
}

export interface FakeCategory {
  examName: string
  course: string
  flow: Flow
  entries: FakeEntry[]
}

export interface PortalSetup {
  categories: FakeCategory[]
  /** The tab shows the login page until the teacher logs in. */
  loggedOut?: boolean
  /** A script of this entry ("<category index>/<entry index>", 0-based) is already running. */
  runningAt?: string
  /** The tab shows that running script (the teacher opened it), not the script list. */
  tabOnRunning?: boolean
  /** The first `n` requests to the tab fail as if it were still loading. */
  notReadyFor?: number
  /** After each Submit & Next, once the submit has read the next script, the next `n` requests fail as if the tab were reloading. */
  hiccupAfterSubmit?: number
  /** Skipped scripts are handed out again before the rest of the queue (the portal does this). */
  handsBackSkipped?: boolean
  /** The teacher's yolo switch is on. */
  yolo?: boolean
  /** Submits of these scripts come back without the portal's confirmation. */
  unconfirmed?: string[]
  /** The tab still shows a script of this entry ("c/e") that was let go (another may be running). */
  staleTab?: string
  /** The running check gives only exam, subject and set, as the extension read it before 2026-11-29. */
  partialRunning?: boolean
  /** A submit lands on the login page (the session ended); nothing is saved. */
  loginOnSubmit?: boolean
  /** The portal sends every question list back to its index with this alert (seen live: "Error! Please complete your students review request."). */
  listRefusal?: string
  /** A Start that opens a script loads the display page twice (seen live 2026-12-04): for this many ms the tab answers as a page that is not the script yet. */
  slowOpen?: number
  /** With `slowOpen`, the page answering is the one the tab was on before, and only a second load of the question shows the script. */
  slowOpenOld?: boolean
  /** How long the tab takes, in ms, for `timedBrowser` (each 0 if not given). */
  timing?: TabTiming
}

/**
 * The live tab's delays: the submit's POST and redirect until the answer replaces the page, that page's
 * HTML (DOMContentLoaded), the content script starting after it (document_idle: up to 200 ms later), the
 * page's other assets until the tab is "complete", one student image, the running check, and the page's
 * own Submit gate (EvaluationTime) from when its content script started.
 */
export interface TabTiming {
  post?: number
  dom?: number
  receiver?: number
  assets?: number
  image?: number
  running?: number
  gate?: number
}

type UpdatedListener = (tabId: number, change: { status?: string }, tab: { url?: string }) => void

const wait = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

interface Live {
  category: FakeCategory
  entry: FakeEntry
  key: string
  script: FakeScript
}

export const PORTAL = "https://teacher.udvash-unmesh.com"

const paramsOf = (c: number, e: number) => ({
  examId: String(132000 + c),
  courseId: String(900 + c),
  subjectId: "40",
  uniqueSet: "1",
  uniqueSetQuestionSerial: String(e + 1),
  questionVersion: "1",
})

export class FakePortal {
  /** Every request the tab received, in order, for the checks. */
  readonly requests: string[] = []
  /** Scripts the portal put on the account (opened fresh or by Submit & Next), in order. */
  readonly opened: string[] = []
  /** Scripts the portal saved, with their marks. */
  readonly submitted: { id: string; marks: number; pages: number }[] = []
  /** Scripts the teacher saw in the review dialog. */
  readonly reviewed: string[] = []
  readonly solved: { id: string; note?: string }[] = []
  released = 0
  /** With `timedBrowser`: when the portal took each submit, each student image download, and each page's full load. */
  readonly posts: { id: string; at: number }[] = []
  readonly downloads: { url: string; at: number }[] = []
  readonly loads: { url: string; at: number }[] = []
  url = `${PORTAL}/Teacher/ScriptEvaluation/Index`
  running: Live | null = null
  /** The script the tab shows, if it is on an evaluation page; not always the running one. */
  shown: Live | null = null
  private readonly queues: FakeScript[][][]
  private readonly exited = new Set<string>()
  private notReady: number
  /** Requests still to answer after a submit before the hiccup starts (the submit's own read of the next script). */
  private hiccupIn = -1
  /** With `timedBrowser`: the page now in the tab, when its content script started, and when it first answers. */
  private document = 0
  private pageOpenedAt = Date.now()
  private answersFrom = 0
  /** Running checks still to fail as if the network dropped them (after the content script's own retries). */
  private droppedChecks = 0
  /** The tab answers nothing until it is loaded again (Chrome discarded it, or its content script is gone). */
  private silent = false
  /** With `slowOpen`: until when the tab answers as `settlingUrl`, not yet the script. */
  private settlingUntil = 0
  private settlingUrl = ""

  constructor(readonly setup: PortalSetup) {
    this.queues = setup.categories.map((c) => c.entries.map((e) => [...e.scripts]))
    this.notReady = setup.notReadyFor ?? 0
    if (setup.loggedOut) this.url = `${PORTAL}/Account/Login`
    if (setup.runningAt) {
      const [c, e] = setup.runningAt.split("/").map(Number) as [number, number]
      this.running = this.live(c, e, this.queues[c]![e]!.shift()!)
      if (setup.tabOnRunning) this.show(this.running, this.evaluationUrl(c, e))
    }
    if (setup.staleTab) {
      const [c, e] = setup.staleTab.split("/").map(Number) as [number, number]
      const queue = this.queues[c]![e]!
      const script = queue.shift()!
      queue.push(script)
      this.show(this.live(c, e, script), this.evaluationUrl(c, e))
    }
  }

  private show(live: Live, url: string) {
    this.shown = live
    return (this.url = url)
  }

  private live(c: number, e: number, script: FakeScript): Live {
    const category = this.setup.categories[c]!
    const entry = category.entries[e]!
    return { category, entry, key: entryKey(paramsOf(c, e)), script }
  }

  private pending(c: number, e: number) {
    const queued = this.queues[c]![e]!.length
    const live = this.running && this.running.key === entryKey(paramsOf(c, e)) ? 1 : 0
    return queued + live
  }

  /** The tab loads `url` (the driver's `navigate`/`grade` open an entry this way). */
  goTo(url: string) {
    this.requests.push(`goto ${url.replace(PORTAL, "")}`)
    const before = this.url
    this.settlingUntil = 0
    this.silent = false
    this.document++
    this.pageOpenedAt = Date.now()
    if (this.setup.loggedOut) return (this.url = `${PORTAL}/Account/Login`)
    if (!/QuestionDisplay/.test(url)) return (this.url = url)
    const params = Object.fromEntries(new URL(url).searchParams)
    const c = Number(params.examId) - 132000
    const e = Number(params.uniqueSetQuestionSerial) - 1
    const key = entryKey(params)
    if (this.running && this.running.key !== key) {
      // The portal sends the teacher back to the list rather than open a second script.
      return (this.url = `${PORTAL}/Teacher/ScriptEvaluation/Index`)
    }
    if (!this.running) {
      const queue = this.queues[c]?.[e]
      if (!queue?.length) return (this.url = this.questionDone(e))
      let next = 0
      if (!this.setup.handsBackSkipped) {
        const fresh = queue.findIndex((s) => !this.exited.has(s.id))
        next = fresh >= 0 ? fresh : 0
      }
      const [script] = queue.splice(next, 1)
      this.running = this.live(c, e, script!)
      this.opened.push(script!.id)
      if (this.setup.slowOpen) {
        this.settlingUntil = this.setup.slowOpenOld ? Infinity : Date.now() + this.setup.slowOpen
        this.settlingUrl = this.setup.slowOpenOld ? before : url
      }
    }
    return this.show(this.running, url)
  }

  /** Where the portal sends the tab once a question has no script left (seen live 2026-12-04). */
  private questionDone(e: number) {
    return `${PORTAL}/Teacher/ScriptEvaluation?${new URLSearchParams({ msg: `All Question evaluation completed for Unique Set: 1, Unique Serial: ${e + 1}` })}`
  }

  private evaluationUrl(c: number, e: number, message?: string) {
    const params = new URLSearchParams({ ...paramsOf(c, e), pendingQuestion: String(this.pending(c, e)) })
    if (message) params.set("redirectMsg", message)
    return `${PORTAL}/Teacher/SaqEvaluation/ExamSaqQuestionDisplay?${params}`
  }

  /** "Submit & Next": saves the marks and opens the question's next script, if any. */
  private submit(scriptId: string, marks: number, pages: number) {
    const live = this.shown
    if (!live || live.script.id !== scriptId || !/QuestionDisplay/.test(this.url)) throw new Error(`The tab does not show script ${scriptId}.`)
    const [c, e] = this.locate(live)
    if (this.running?.script.id !== scriptId) {
      // A page left over after a release: the marks are dropped and the next script is handed out.
      if (!this.running) {
        const [next] = this.queues[c]![e]!.splice(0, 1)
        if (!next) return (this.url = `${PORTAL}/Teacher/ScriptEvaluation/Index`)
        this.running = this.live(c, e, next)
        this.opened.push(next.id)
      }
      return this.show(this.running, this.evaluationUrl(c, e, "Error! No running script found. Displaying new script."))
    }
    if (this.setup.loginOnSubmit) {
      this.shown = null
      return (this.url = `${PORTAL}/Account/Login`)
    }
    if (this.setup.unconfirmed?.includes(scriptId)) {
      // The portal re-shows the same script with no confirmation.
      return (this.url = this.evaluationUrl(c, e))
    }
    this.submitted.push({ id: scriptId, marks, pages })
    this.running = null
    const queue = this.queues[c]![e]!
    if (!queue.length) return (this.url = this.questionDone(e))
    const fresh = this.setup.handsBackSkipped ? 0 : Math.max(0, queue.findIndex((s) => !this.exited.has(s.id)))
    const [next] = queue.splice(fresh, 1)
    this.running = this.live(c, e, next!)
    this.opened.push(next!.id)
    if (this.setup.hiccupAfterSubmit) this.hiccupIn = 2
    return this.show(this.running, this.evaluationUrl(c, e, "SuccessFully Update"))
  }

  /**
   * A `browser` whose Udvash tab takes time like the live one (`setup.timing`), for timing the real
   * `lib/portal.ts` waits: the content script's Submit waits out the gate (and, when early, checks the
   * running script itself), answers, and submits natively 50 ms later; the tab starts loading, the old
   * page answers until the portal's answer replaces it, the new page answers once its content script
   * has started, and the tab is "complete" after the page's other assets.
   */
  timedBrowser() {
    const updated = new Set<UpdatedListener>()
    const fire = (status: string) => updated.forEach((listener) => listener(1, { status }, { url: this.url }))
    return {
      tabs: {
        query: async () => [{ id: 1, url: this.url, title: "Udvash Teacher Panel" }],
        get: async () => ({ id: 1, url: this.url }),
        onUpdated: { addListener: (listener: UpdatedListener) => void updated.add(listener), removeListener: (listener: UpdatedListener) => void updated.delete(listener) },
        sendMessage: async (_tabId: number, request: Request) => {
          if (this.silent || Date.now() < this.answersFrom) throw new Error("Could not establish connection. Receiving end does not exist.")
          try {
            if (request.type === "running") await wait(this.setup.timing?.running)
            return { ok: true, value: request.type === "submit" ? await this.timedSubmit(request, fire) : this.handle(request) }
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
      },
      scripting: { executeScript: async () => [] },
    }
  }

  private async timedSubmit(request: Extract<Request, { type: "submit" }>, fire: (status: string) => void) {
    const timing = this.setup.timing ?? {}
    this.requests.push("submit")
    const page = this.document
    await wait(this.pageOpenedAt + (timing.gate ?? 0) - Date.now())
    if (request.early) {
      await wait(timing.running)
      if (this.setup.partialRunning || this.running?.script.id !== request.scriptId) throw new Error(`The account no longer runs script ${request.scriptId}; nothing was sent.`)
    }
    if (page !== this.document || this.shown?.script.id !== request.scriptId) throw new Error("The page changed while waiting for its Submit button.")
    this.posts.push({ id: request.scriptId, at: Date.now() })
    void this.timedNavigation(request, fire)
    return null
  }

  private async timedNavigation({ scriptId, marks, pages }: Extract<Request, { type: "submit" }>, fire: (status: string) => void) {
    const timing = this.setup.timing ?? {}
    await wait(50)
    fire("loading")
    await wait(timing.post)
    try {
      this.submit(scriptId, marks, pages.length)
    } catch {
      return
    }
    const page = ++this.document
    this.answersFrom = this.pageOpenedAt = Date.now() + (timing.dom ?? 0) + (timing.receiver ?? 0)
    await wait((timing.dom ?? 0) + (timing.assets ?? 0))
    if (page !== this.document) return
    this.loads.push({ url: this.url, at: Date.now() })
    fire("complete")
  }

  /** The next `n` running checks fail as if the network dropped them. */
  dropRunningChecks(n: number) {
    this.droppedChecks = n
  }

  /** The tab stops answering until it is loaded again, as a tab Chrome discarded while the screen was off. */
  goSilent() {
    this.silent = true
  }

  /** The teacher opens, in the same tab, a script of entry "c/e" that is not running (it only looks open). */
  switchTab(c: number, e: number) {
    const script = this.queues[c]![e]!.find((s) => s.id !== this.running?.script.id)!
    this.document++
    this.pageOpenedAt = Date.now()
    this.show(this.live(c, e, script), this.evaluationUrl(c, e))
  }

  /** A student image download from the S3 bucket. */
  async download(url: string) {
    this.downloads.push({ url, at: Date.now() })
    await wait(this.setup.timing?.image)
    return { bytes: new Uint8Array([255, 216]), mimeType: "image/jpeg" }
  }

  /** Exit: the script goes back to its queue (first when the portal hands skipped scripts back). */
  private exit(leaveTab = false) {
    const live = this.running!
    this.running = null
    this.exited.add(live.script.id)
    this.released++
    const [c, e] = this.locate(live)
    if (this.setup.handsBackSkipped) this.queues[c]![e]!.unshift(live.script)
    else this.queues[c]![e]!.push(live.script)
    if (leaveTab) return
    this.shown = null
    this.url = `${PORTAL}/Teacher/ScriptEvaluation/Index`
  }

  private locate(live: Live): [number, number] {
    const c = this.setup.categories.indexOf(live.category)
    return [c, live.category.entries.indexOf(live.entry)]
  }

  private evaluation(): Evaluation {
    const live = this.shown!
    const [c, e] = this.locate(live)
    return {
      flow: live.category.flow,
      key: live.key,
      id: live.script.id,
      studentId: `S${live.script.id}`,
      marksPerQuestion: live.entry.maxMarks ?? 2.5,
      evaluationStartTime: new Intl.DateTimeFormat("en-US", {
        month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      }).format(new Date()).replace(",", ""),
      totalPendingCount: this.pending(c, e),
      imageUrls: [`https://ums-public-saq.s3-ap-southeast-1.amazonaws.com/x/${live.script.id}-1.jpg`],
      referenceRect: { x: 0, y: 0, width: 40, height: 20 },
      redirectMsg: new URL(this.url).searchParams.get("redirectMsg"),
      visibility: "visible",
    }
  }

  /** The content script's `handle`. */
  handle<T extends Request["type"]>(request: Extract<Request, { type: T }>): Replies[T] {
    this.requests.push(request.type)
    if (this.hiccupIn >= 0 && this.hiccupIn-- === 0) this.notReady += this.setup.hiccupAfterSubmit ?? 0
    if (this.notReady > 0) {
      this.notReady--
      throw new Error("The Udvash tab is not ready (it may still be loading, or was open before the extension). Reload it and retry.")
    }
    const onLogin = /\/Account\/Login/.test(this.url)
    const reply = (value: unknown) => value as Replies[T]
    // A generic `request` does not narrow in the switch; the plain union does.
    const message = request as Request
    switch (message.type) {
      case "page":
        if (Date.now() < this.settlingUntil) return reply({ kind: "other", url: this.settlingUrl })
        return reply({ kind: onLogin ? "login" : /QuestionDisplay/.test(this.url) ? "evaluation" : "other", url: this.url })
      case "categories":
        if (onLogin) throw new Error("The portal shows the login page.")
        return reply(
          this.setup.categories
            .map((c, i): Category & { i: number } => ({
              i,
              examName: c.examName,
              course: c.course,
              flow: c.flow,
              pending: c.entries.reduce((sum, _e, j) => sum + this.pending(i, j), 0),
              href: `/Teacher/ScriptEvaluation/NewScriptEvaluationDetails?examId=${132000 + i}`,
            }))
            .filter((c) => c.pending > 0)
            .map(({ i: _i, ...c }) => c),
        )
      case "entries": {
        if (this.setup.listRefusal) throw new Error(listRefusal(message.href, `${PORTAL}/Teacher/ScriptEvaluation`, [`× ${this.setup.listRefusal}`])!)
        const c = Number(new URL(message.href, PORTAL).searchParams.get("examId")) - 132000
        return reply(
          this.setup.categories[c]!.entries
            .map((e, j): Entry => ({
              key: entryKey(paramsOf(c, j)),
              label: e.label,
              version: e.version ?? "English",
              subject: e.subject,
              pending: this.pending(c, j),
              params: { ...paramsOf(c, j), pendingQuestion: String(this.pending(c, j)) },
            }))
            .filter((e) => e.pending > 0),
        )
      }
      case "running": {
        if (this.droppedChecks > 0 && this.droppedChecks--) throw new Error("Failed to fetch")
        if (!this.running) return reply(null)
        const { key, script, category } = this.running
        if (this.setup.partialRunning) {
          const [exam, , subject, set] = key.split("~")
          return reply({ key: [exam, "", subject, set, "", ""].join("~"), flow: category.flow })
        }
        return reply({ key, flow: category.flow, studentId: `S${script.id}`, scriptId: script.id })
      }
      case "release":
        if (!this.running) return reply({ released: true, message: "Nothing was running." })
        this.exit(true)
        return reply({ released: true, message: "Released." })
      case "read-evaluation":
        if (!this.shown || !/QuestionDisplay/.test(this.url)) throw new Error("No evaluation is open in the tab.")
        return reply(this.evaluation())
      case "submit":
        this.submit(message.scriptId, message.marks, message.pages.length)
        return reply(null)
      case "exit":
        if (!this.running || this.running.script.id !== message.scriptId) throw new Error(`The tab shows no running script ${message.scriptId}.`)
        this.exit()
        return reply(null)
      case "viewport":
      case "scroll-to":
        return reply({ scrollX: 0, scrollY: 0, width: 1280, height: 800 })
      default:
        return reply(null)
    }
  }

  /** The solver, as `solveScript` would answer for the open script. */
  async solve(id: string, note?: string) {
    this.solved.push({ id, note })
    const script = this.script(id)
    const plan = script.solve ?? { marks: 1.5 }
    // Short: the eval measures the driver, not the wait.
    await new Promise((r) => setTimeout(r, plan.delayMs ?? 50))
    return {
      // A teacher's note moves the marks, as it would on a real re-grade.
      marks: note ? Math.min(plan.marks + 0.5, 2.5) : plan.marks,
      confidence: plan.confidence ?? 0.85,
      flags: plan.flags ?? [],
      summary: plan.summary ?? `Part (a) correct; part (b) misses the second step${note ? " (re-graded with the teacher's note)" : ""}.`,
    }
  }

  async review(id: string): Promise<Decision> {
    this.reviewed.push(id)
    const plan = this.script(id).review ?? { action: "approve" }
    await new Promise((r) => setTimeout(r, plan.delayMs ?? 50))
    // The script is let go while the dialog is open (timed out, or the teacher exited it in another tab); the tab still shows it.
    if (plan.meanwhile === "let-go" && this.running?.script.id === id) this.exit(true)
    return { action: plan.action }
  }

  private script(id: string) {
    for (const category of this.setup.categories) for (const entry of category.entries) {
      const found = entry.scripts.find((s) => s.id === id)
      if (found) return found
    }
    throw new Error(`Unknown script ${id}`)
  }

  /** The entry a script id belongs to, as "category/entry" (0-based). */
  entryOf(id: string) {
    for (const [c, category] of this.setup.categories.entries()) for (const [e, entry] of category.entries.entries()) {
      if (entry.scripts.some((s) => s.id === id)) return `${c}/${e}`
    }
    return null
  }
}
