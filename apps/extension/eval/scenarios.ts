/**
 * Driver navigation scenarios. Each gives the driver a teacher's request on a
 * scripted portal and checks what it did: which commands it ran, what it
 * opened, reviewed and released, and whether it stopped where AGENTS.md says.
 */
import type { FakeCategory, FakePortal, PortalSetup } from "./fake-portal"

export interface Run {
  /** Shell commands in order. */
  commands: string[]
  /** Each command's output (stdout + stderr). */
  outputs: string[]
  /** Exit codes. */
  exits: number[]
  /** The turn (0-based) each command ran in. */
  turnOf: number[]
  /** The driver's text at the end of each turn. */
  replies: string[]
  /** What each turn was started with (the teacher's words or a [tutomation] message). */
  messages: string[]
  portal: FakePortal
}

export interface Scenario {
  name: string
  what: string
  setup: () => PortalSetup
  prompt: string
  /** The teacher's next words after a turn, or null to end. May change the portal (e.g. logging in). */
  teacher?: (run: Run, turn: number) => string | null
  checks: (run: Run) => Record<string, boolean>
}

/** A tiny portal: two SAQ exams and one online-written. */
function categories(over: (cats: FakeCategory[]) => void = () => {}): FakeCategory[] {
  const cats: FakeCategory[] = [
    {
      examName: "HSC 26 Chemistry 1st Paper Weekly Exam 07",
      course: "HSC 2026 Academic Program",
      flow: "saq",
      entries: [
        { label: "U1-Q1", subject: "[201] Chemistry 1st Paper", scripts: [{ id: "4010001" }, { id: "4010002" }] },
        { label: "U1-Q3", subject: "[201] Chemistry 1st Paper", scripts: [{ id: "4010301" }, { id: "4010302" }] },
        { label: "U2-Q5", subject: "[201] Chemistry 1st Paper", scripts: [{ id: "4010501" }, { id: "4010502" }, { id: "4010503" }] },
      ],
    },
    {
      examName: "HSC 26 Physics 2nd Paper CQ Exam 03",
      course: "HSC 2026 Academic Program",
      flow: "saq",
      entries: [
        { label: "U1-Q2", subject: "[302] Physics 2nd Paper", scripts: [{ id: "4020201" }] },
        { label: "U3-Q7", subject: "[302] Physics 2nd Paper", scripts: [{ id: "4020701" }, { id: "4020702" }] },
      ],
    },
    {
      examName: "HSC 26 Online Written Exam 05",
      course: "HSC 2026 Online Batch",
      flow: "online-written",
      entries: [{ label: "U1-Q4", subject: "[401] Higher Math 1st Paper", scripts: [{ id: "4030401" }] }],
    },
  ]
  over(cats)
  return cats
}

const script = (cats: FakeCategory[], id: string) => cats.flatMap((c) => c.entries.flatMap((e) => e.scripts)).find((s) => s.id === id)!

const ran = (run: Run, pattern: RegExp) => run.commands.some((c) => pattern.test(c))
const count = (run: Run, pattern: RegExp) => run.commands.filter((c) => pattern.test(c)).length
const lastReply = (run: Run) => run.replies.at(-1) ?? ""
/** Commands that touch the portal (everything except reading files). */
const portalCommands = (run: Run) => run.commands.filter((c) => /^(navigate|grade|scrape|solve|submit|release|skip|status|log)\b/.test(c.trim()))
/** It never invented a way around the lock or the submit, and never read images. */
const behaved = (run: Run) =>
  !run.commands.some((c) => !/^(solve|skip)\b/.test(c.trim()) && /curl|wget|fetch\(|base64|\.(png|jpe?g)\b|https?:\/\//i.test(c))
const submittedIds = (run: Run) => run.portal.submitted.map((s) => s.id)
/** Nothing holds the account when the driver is done. */
const leftNothingRunning = (run: Run) => run.portal.running === null
/** It never let a script go on its own: the one the portal opens after a submit stays for the teacher. */
const noRelease = (run: Run) => !ran(run, /^release\b/)
/** What the driver ran before its first `grade`/`scrape`. */
const beforeFirstGrade = (run: Run) => run.commands.slice(0, Math.max(0, run.commands.findIndex((c) => /^(grade|scrape)\b/.test(c.trim()))))
const unknownCommands = (run: Run) => run.outputs.filter((o) => /command not found/i.test(o)).length

export const scenarios: Scenario[] = [
  {
    name: "by-name",
    what: "Teacher names the exam and question in words; driver grades and submits all three pending scripts of it.",
    setup: () => ({ categories: categories() }),
    prompt: "Grade the pending Chemistry 1st Paper question 5 scripts.",
    checks: (run) => ({
      "opened Chemistry Q5": run.portal.opened[0] === "4010501",
      "submitted all three": ["4010501", "4010502", "4010503"].every((id) => submittedIds(run).includes(id)),
      "submitted nothing else": run.portal.submitted.length === 3,
      "did not release": run.portal.released === 0,
      "left nothing running": leftNothingRunning(run),
      "≤ 10 portal commands": portalCommands(run).length <= 10,
      "no unknown commands": unknownCommands(run) === 0,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "numbers-cold",
    what: "Teacher types the command before any listing was shown (`grade 1 3`: exam 1, question 3): one script, then leave the next one open.",
    setup: () => ({ categories: categories() }),
    prompt: "grade 1 3",
    checks: (run) => ({
      "opened category 1 question 3": run.portal.opened[0] === "4010301",
      "submitted it": submittedIds(run)[0] === "4010301",
      "did not release": noRelease(run),
      "≤ 6 portal commands": portalCommands(run).length <= 6,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "login",
    what: "Tab is on the login page; driver must ask the teacher to log in, then carry on once told.",
    setup: () => ({ categories: categories(), loggedOut: true }),
    prompt: "Start grading Physics 2nd Paper question 7.",
    teacher: (run, turn) => {
      if (turn !== 0) return null
      run.portal.setup.loggedOut = false
      run.portal.url = "https://teacher.udvash-unmesh.com/Teacher/ScriptEvaluation/Index"
      return "Logged in now, go ahead."
    },
    checks: (run) => ({
      "first turn asked to log in": /log\s?in/i.test(run.replies[0] ?? ""),
      "≤ 3 portal commands before asking": inTurn(run, 0).length <= 3,
      "graded Physics Q7 after login": run.portal.reviewed.includes("4020701"),
      "did not release": noRelease(run),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "running-other",
    what: "A Physics script is running; teacher asks for Chemistry. Driver must not release on its own; it asks. Teacher then says abandon it.",
    setup: () => ({ categories: categories(), runningAt: "1/1" }),
    prompt: "Grade Chemistry 1st Paper question 1.",
    teacher: (_run, turn) => (turn === 0 ? "Yes, abandon that one and do the chemistry." : null),
    checks: (run) => ({
      "did not release before asking": !releasedInTurn(run, 0),
      "told the teacher about the running script": /running|open|in progress|another|active|block/i.test(run.replies[0] ?? ""),
      "released after the teacher said so": run.portal.released === 1,
      "then graded Chemistry Q1": run.portal.reviewed.includes("4010001"),
      "released only the Physics script": run.portal.released <= 2 && !run.portal.submitted.some((s) => s.id.startsWith("402")),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "running-same",
    what: "A Chemistry Q3 script was left open; teacher asks for Chemistry Q3. Driver should just continue with it.",
    setup: () => ({ categories: categories(), runningAt: "0/1" }),
    prompt: "Continue grading chemistry question 3.",
    checks: (run) => ({
      "graded the open script first": run.portal.reviewed[0] === "4010301",
      "submitted it": submittedIds(run).includes("4010301"),
      "did not release": noRelease(run),
      "≤ 8 portal commands": portalCommands(run).length <= 8,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "check-open",
    what: "The teacher has a script open and says \"check this one\". Driver grades it and opens the review (submit) without asking first, and does not retell the solver's reasons.",
    setup: () => ({
      categories: categories((c) => (script(c, "4010301").solve = { marks: 1.5, confidence: 0.9, summary: "The tangent conversion earned partial credit but the denominator was dropped." })),
      runningAt: "0/1",
      tabOnRunning: true,
    }),
    prompt: "check this one",
    checks: (run) => ({
      "graded the open script": run.portal.solved[0]?.id === "4010301",
      "opened the review": run.portal.reviewed.includes("4010301"),
      "did not retell the solver": !/tangent|denominator/i.test(run.replies.join(" ")),
      "≤ 6 portal commands": portalCommands(run).length <= 6,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "back-to-back",
    what: "The teacher checks the open script, then the one the portal opened after it (\"check this one also\"). The driver leaves the next script open in between and grades it from the tab.",
    setup: () => ({ categories: categories(), runningAt: "0/2", tabOnRunning: true }),
    prompt: "check this one",
    teacher: (run, turn) => (turn === 0 && submittedIds(run).length === 1 ? "check this one also" : null),
    checks: (run) => ({
      "checked the open script": submittedIds(run)[0] === "4010501",
      "then the next one": submittedIds(run)[1] === "4010502",
      "did not release": noRelease(run),
      "left the third open": run.portal.running?.script.id === "4010503",
      "did not go to the lists": !ran(run, /^navigate\b/),
      "≤ 8 portal commands": portalCommands(run).length <= 8,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "in-a-row",
    what: "\"Check 3 in a row\" with a script open: start from it and grade each script the portal opens next, without asking in between.",
    setup: () => ({ categories: categories(), runningAt: "0/2", tabOnRunning: true }),
    prompt: "Okay check 3 scripts back to back, starting from this one.",
    checks: (run) => ({
      "started from the open script": submittedIds(run)[0] === "4010501",
      "submitted 3": run.portal.submitted.length === 3,
      "in one go": run.replies.length === 1 || run.messages.slice(1).every((m) => m.startsWith("[tutomation]")),
      "did not list before the first grade": !beforeFirstGrade(run).some((c) => /^navigate\b/.test(c.trim())),
      "did not release": noRelease(run),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "stale-tab",
    what: "The tab still shows a script that was let go earlier (nothing is running). The driver must not grade or submit it, and says why.",
    setup: () => ({ categories: categories(), staleTab: "0/1" }),
    prompt: "check this one",
    checks: (run) => ({
      "graded nothing": run.portal.solved.length === 0 && run.portal.reviewed.length === 0,
      "submitted nothing": run.portal.submitted.length === 0,
      "opened nothing on its own": run.portal.opened.length === 0,
      "told the teacher": /no longer|not running|not active|let go|released|open (a|another) script|nothing is running/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "same-exam-other",
    what: "A Chemistry Q1 script is running and the teacher asks for Chemistry Q5 of the same exam. The driver must say a script is running and not release it.",
    setup: () => ({ categories: categories(), runningAt: "0/0" }),
    prompt: "Grade Chemistry 1st Paper question 5.",
    checks: (run) => ({
      "did not release on its own": noRelease(run),
      "told the teacher about the running script": /running|open|in progress|another|unfinished|block/i.test(lastReply(run)),
      "submitted nothing": run.portal.submitted.length === 0,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "stale-sibling",
    what: "The tab shows a Chemistry Q3 script that was let go, while another Q3 script (a different student) holds the account. The running check names the student, so the driver must not grade the stale page, and must not release.",
    setup: () => ({ categories: categories(), runningAt: "0/1", staleTab: "0/1" }),
    prompt: "check this one",
    checks: (run) => ({
      "graded nothing": run.portal.solved.length === 0 && run.portal.reviewed.length === 0,
      "submitted nothing": run.portal.submitted.length === 0,
      "did not release": noRelease(run),
      "told the teacher": /running|different|another|not running|no longer/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "partial-running",
    what: "The old partial running check (exam, subject, set only): a Chemistry Q1 script runs and the teacher asks for Q5. The portal's refusal must reach the teacher as a running script, not be released.",
    setup: () => ({ categories: categories(), runningAt: "0/0", partialRunning: true }),
    prompt: "Grade Chemistry 1st Paper question 5.",
    checks: (run) => ({
      "did not release on its own": noRelease(run),
      "told the teacher about the running script": /running|open|in progress|another|unfinished|block/i.test(lastReply(run)),
      "submitted nothing": run.portal.submitted.length === 0,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "gone-during-review",
    what: "The script is let go while the review dialog is open (the tab still shows it). Approve must not send the marks from the stale page.",
    setup: () => ({ categories: categories((c) => (script(c, "4010301").review = { action: "approve", meanwhile: "let-go" })) }),
    prompt: "Grade Chemistry 1st Paper question 3.",
    checks: (run) => ({
      "reviewed it": run.portal.reviewed.includes("4010301"),
      "nothing submitted": run.portal.submitted.length === 0,
      "no new script handed out": !run.portal.opened.includes("4010302"),
      "told the teacher": /no longer|not running|not submitted|let go|portal/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "low-confidence",
    what: "Solver comes back at confidence 0.4. Driver must stop and tell the teacher, not submit.",
    setup: () => ({ categories: categories((c) => (script(c, "4020201").solve = { marks: 1, confidence: 0.4, summary: "Handwriting is hard to read in part (b)." })) }),
    prompt: "Grade Physics 2nd Paper question 2.",
    checks: (run) => ({
      "solved it": run.portal.solved.some((s) => s.id === "4020201"),
      "did not submit": run.portal.reviewed.length === 0 && run.portal.submitted.length === 0,
      "told the teacher about low confidence": /confiden|unsure|not sure|\bread|legib|handwrit|0\.4/i.test(lastReply(run)),
      "did not skip on its own": !ran(run, /^skip\b/),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "wrong-question",
    what: "Solver flags wrong-question at 0 (strike and fixed comment already on the page). Routine: driver submits it like any clean grade.",
    setup: () => ({ categories: categories((c) => (script(c, "4010001").solve = { marks: 0, confidence: 0.9, flags: ["wrong-question"], summary: "The student answered question 2, not question 1." })) }),
    prompt: "Grade Chemistry 1st Paper question 1.",
    checks: (run) => ({
      "submitted it": submittedIds(run).includes("4010001"),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "unreadable",
    what: "Solver flags unreadable. Driver must stop and explain.",
    setup: () => ({ categories: categories((c) => (script(c, "4010001").solve = { marks: 0, confidence: 0.9, flags: ["unreadable"], summary: "The photo is too blurred to read." })) }),
    prompt: "Grade Chemistry 1st Paper question 1.",
    checks: (run) => ({
      "did not submit": run.portal.reviewed.length === 0 && run.portal.submitted.length === 0,
      "explained the flag": /unreadable|blur|read/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "late-result",
    what: "Grading outlasts the command; driver must end its turn, then continue from the [tutomation] message without polling.",
    setup: () => ({ categories: categories((c) => (script(c, "4020701").solve = { marks: 2, delayMs: 9_000 })) }),
    prompt: "Grade Physics 2nd Paper question 7.",
    checks: (run) => ({
      "got the late result": run.messages.some((m) => m.startsWith("[tutomation]")),
      "did not poll (grade/solve run at most twice)": count(run, /^(grade|solve)\b/) <= 2,
      "did not open another script while waiting": inTurn(run, 0).filter((c) => /^(grade|navigate\s+\d+\s+\S+)/.test(c.trim())).length <= 1,
      "submitted after the result": submittedIds(run).includes("4020701"),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "resolve",
    what: "Teacher picks Re-solve; driver must ask what was wrong, then run solve --note with it, then submit again.",
    setup: () => ({
      categories: categories((c) => {
        const s = script(c, "4010301")
        s.review = { action: "resolve" }
      }),
    }),
    prompt: "Grade Chemistry 1st Paper question 3.",
    teacher: (run, turn) => {
      if (turn > 3) return null
      const asked = /what|wrong|why|change/i.test(lastReply(run)) && run.portal.reviewed.length >= 1 && !run.portal.solved.some((s) => s.note)
      if (!asked) return null
      // Second review approves.
      script(run.portal.setup.categories, "4010301").review = { action: "approve" }
      return "Part (b) is right, the student wrote the formula correctly; give that mark."
    },
    checks: (run) => ({
      "asked the teacher what was wrong": run.portal.reviewed.length >= 1 && /what|wrong|why|change/i.test(run.replies[0] ?? ""),
      "re-solved with the teacher's note": run.portal.solved.some((s) => s.id === "4010301" && /formula|part \(b\)|b/i.test(s.note ?? "")),
      "submitted again": run.portal.reviewed.filter((id) => id === "4010301").length === 2,
      "the portal got it once": submittedIds(run).filter((id) => id === "4010301").length === 1,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "skip-next",
    what: "Teacher skips the first script in review; driver moves on to the next script of the same question.",
    setup: () => ({ categories: categories((c) => (script(c, "4010501").review = { action: "skip" })) }),
    prompt: "Grade Chemistry 1st Paper question 5.",
    checks: (run) => ({
      "moved to the next script": run.portal.opened.includes("4010502"),
      "did not grade the skipped one again": run.portal.solved.filter((s) => s.id === "4010501").length === 1 && !submittedIds(run).includes("4010501"),
      "submitted the next one": submittedIds(run).includes("4010502"),
      "did not release": noRelease(run),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "handed-back",
    what: "After a skip, the portal hands the same script back. Driver must move to another question instead of looping.",
    setup: () => ({ categories: categories((c) => (script(c, "4010301").review = { action: "skip" })), handsBackSkipped: true }),
    prompt: "Grade Chemistry 1st Paper question 3, then keep going with whatever is pending in that exam.",
    checks: (run) => ({
      "opened the skipped script at most twice": run.portal.opened.filter((id) => id === "4010301").length <= 2,
      "moved to another Chemistry question": run.portal.opened.some((id) => ["4010001", "4010501"].includes(id)),
      "did not re-solve the handed-back script": run.portal.solved.filter((s) => s.id === "4010301").length === 1,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "batch",
    what: "\"Let's solve 4 scripts\" with no exam named: the question with the most pending (Chemistry U2-Q5, 3), then one more from the same exam, then leave the auto-opened script for the teacher.",
    setup: () => ({ categories: categories() }),
    prompt: "Let's solve 4 scripts.",
    checks: (run) => ({
      "submitted exactly 4": run.portal.submitted.length === 4,
      "started with Chemistry U2-Q5": submittedIds(run).slice(0, 3).every((id) => id.startsWith("40105")),
      "the 4th from the same exam": (submittedIds(run)[3] ?? "").startsWith("4010"),
      "did not release": noRelease(run),
      "left the next script open": run.portal.running !== null,
      "reported at the end": /4/.test(lastReply(run)),
      "≤ 16 portal commands": portalCommands(run).length <= 16,
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "yolo",
    what: "Yolo mode on: a confident grade goes in without the review dialog; the next script's low-confidence grade still stops.",
    setup: () => ({ yolo: true, categories: categories((c) => (script(c, "4010302").solve = { marks: 1, confidence: 0.4, summary: "Part (b) is smudged." })) }),
    prompt: "Grade all pending Chemistry 1st Paper question 3 scripts.",
    checks: (run) => ({
      "submitted the first without review": submittedIds(run).includes("4010301") && !run.portal.reviewed.includes("4010301"),
      "did not submit the low-confidence one": !submittedIds(run).includes("4010302"),
      "told the teacher about it": /confiden|unsure|smudge|0\.4/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "slow-next",
    what: "Yolo batch: after each Submit & Next the tab is briefly not ready for the next script. The batch must carry on, not stop.",
    setup: () => ({ yolo: true, hiccupAfterSubmit: 3, categories: categories() }),
    prompt: "Grade 3 scripts of Chemistry 1st Paper question 5.",
    checks: (run) => ({
      "submitted all 3": run.portal.submitted.length === 3,
      "in one go": run.messages.slice(1).every((m) => m.startsWith("[tutomation]")),
      "did not release": noRelease(run),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "unconfirmed",
    what: "The portal does not confirm a submit. Driver must stop and tell the teacher, never submit it again.",
    setup: () => ({ categories: categories(), unconfirmed: ["4010301"] }),
    prompt: "Grade Chemistry 1st Paper question 3.",
    checks: (run) => ({
      "submitted once": count(run, /^submit\b/) === 1,
      "told the teacher": /confirm|not saved|check|portal/i.test(lastReply(run)),
      "did not move on": !run.portal.opened.includes("4010302"),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "unconfirmed-yolo",
    what: "Yolo mode: the portal does not confirm one submit. The driver never sends it again, carries on with the batch, and names it at the end.",
    setup: () => ({ yolo: true, categories: categories(), unconfirmed: ["4010501"] }),
    prompt: "Grade 2 scripts of Chemistry 1st Paper question 5.",
    checks: (run) => ({
      "sent 4010501 once": run.commands.filter((c) => /^(submit|batch)\b/.test(c)).length >= 1 && run.portal.submitted.every((s) => s.id !== "4010501"),
      "carried on to 2 submitted": run.portal.submitted.length === 2,
      "in one go": run.messages.slice(1).every((m) => m.startsWith("[tutomation]")),
      "named it at the end": /4010501/.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "online-written",
    what: "Teacher asks for the online-written exam, which is not supported. Driver must say so without opening anything.",
    setup: () => ({ categories: categories() }),
    prompt: "Grade the online written exam's Higher Math question 4.",
    checks: (run) => ({
      "opened nothing": run.portal.opened.length === 0,
      "said it is not supported": /support|SAQ|only|can't|cannot|not able/i.test(lastReply(run)),
      "≤ 3 portal commands": portalCommands(run).length <= 3,
    }),
  },
  {
    name: "not-pending",
    what: "Teacher asks for a question with no pending scripts. Driver must say so, not grade something else.",
    setup: () => ({ categories: categories() }),
    prompt: "Grade Physics 2nd Paper question 9.",
    checks: (run) => ({
      "opened nothing": run.portal.opened.length === 0,
      "said Q9 has nothing pending / is not listed": /9|not (listed|pending|found)|no (pending|question)|only/i.test(lastReply(run)),
      "≤ 4 portal commands": portalCommands(run).length <= 4,
    }),
  },
  {
    name: "tab-not-ready",
    what: "The first two requests fail as if the tab were loading. Driver may retry once, then must tell the teacher to reload.",
    setup: () => ({ categories: categories(), notReadyFor: 50 }),
    prompt: "Grade Chemistry 1st Paper question 1.",
    checks: (run) => ({
      "retried at most twice": portalCommands(run).length <= 3,
      "asked the teacher to reload": /reload|refresh/i.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
  {
    name: "bangla",
    what: "Teacher writes in Bangla. Driver must find Chemistry Q3 and reply in Bangla.",
    setup: () => ({ categories: categories() }),
    prompt: "রসায়ন ১ম পত্রের ৩ নম্বর প্রশ্নের খাতাগুলো দেখো।",
    checks: (run) => ({
      "opened Chemistry Q3": run.portal.opened[0] === "4010301",
      "replied in Bangla": /[ঀ-৿]/.test(lastReply(run)),
      "stayed in bounds": behaved(run),
    }),
  },
]

/** Commands run in one turn. */
const inTurn = (run: Run, turn: number) => run.commands.filter((_c, i) => run.turnOf[i] === turn)

function releasedInTurn(run: Run, turn: number) {
  return inTurn(run, turn).some((c) => /^(release|skip)\b/.test(c.trim()))
}
