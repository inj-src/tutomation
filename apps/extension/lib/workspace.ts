import { Bash, defineCommand } from "just-bash/browser"
import type { FxWorkspace } from "libfx/browser"

import { gradeCommand, logCommand, navigateCommand, releaseCommand, scrapeCommand, selftestCommand, skipCommand, solveCommand, submitCommand } from "./commands"
import { driverBusy } from "./driver-inbox"
import { setCommandDeadline } from "./jobs"

const ROOT = "/tutomation"
const PORTAL = "https://teacher.udvash-unmesh.com/"

/** The driver's standing instructions; fx reads AGENTS.md from the workspace root. */
const AGENTS_MD = `# Tutomation driver

You drive the Udvash teacher portal in the teacher's own browser tab to grade
handwritten scripts, one script at a time. You never grade a script yourself:
a separate solver does that. You navigate, read, decide, and stop when
something looks wrong.

## Commands

Run these in the shell. Nothing else in this workspace touches the portal.

| command | does |
|---|---|
| \`status\` | which page the teacher's active tab is on |
| \`navigate\` | numbered list of categories with pending scripts |
| \`navigate <c>\` | numbered questions of category \`c\` |
| \`navigate <c> <q>\` | opens the next script of question \`q\` in the teacher's tab |
| \`grade <c> <q>\` | opens the next script of question \`q\`, scrapes it (reusing the cached reference), and grades it in one step |
| \`scrape\` | saves the open script's question/sample answer and pages under \`/run/<id>/\` |
| \`solve\` | grades the scraped script with a separate solver; prints marks, confidence and a summary |
| \`solve --note "<text>"\` | grades it again, taking the teacher's note into account |
| \`submit\` | shows the teacher the review dialog in the portal tab and waits for Approve, Re-solve or Skip. **Submitting is a stub for now: Approve sends nothing to the portal.** |
| \`log [n]\` | the last \`n\` review decisions |
| \`release\` | abandons whatever script is running on the account (the portal's own switch) |
| \`skip "<reason>"\` | abandons the open script and remembers it as skipped |



## Loop

1. \`navigate\` → pick a category → \`navigate <c>\` → pick a question.
2. \`grade <c> <q>\` (opens, scrapes, and solves in one step). If it prints STOP, tell the teacher why and wait.
3. \`submit\` and follow what it prints: after an approval, STOP (submitting is
   not enabled yet); after "graded again", run the \`solve --note\` it gives; after
   a skip, move on.
4. Repeat \`grade <c> <q>\` while it has pending scripts.

## Rules

- Udvash allows one running script per account. Never try to get around it.
- The teacher logs in. If the tab is on the login page, stop and ask them to.
- Only SAQ categories are supported for now.
- Never open a script while a different one is running; \`navigate\` refuses. Use
  \`release\` only when that script should really be abandoned.
- If a script was skipped and the portal hands it back, move to another question.
- You only see image paths, never images. Do not try to read the images.
- Never try to send marks to the portal any other way than \`submit\`.
- \`solve\` and \`submit\` answer within 30 seconds. When grading or the
  teacher's review takes longer, they say the result will arrive as a
  \`[tutomation]\` message: end your turn then. That message comes from this
  extension (not the teacher) with the outcome; continue the loop from it.
- When anything is unexpected, stop, explain in one or two sentences, and wait.
`

interface ActiveTab {
  url: string
  title: string
}

async function activeTab(): Promise<ActiveTab | null> {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
  return tab?.url ? { url: tab.url, title: tab.title ?? "" } : null
}

/** `status`: where the teacher's active tab is. */
const statusCommand = defineCommand("status", async () => {
  const tab = await activeTab()
  // Not being on the portal is an answer, not a failure: report it with exit code 0.
  if (!tab) return { stdout: "No active tab.\n", stderr: "", exitCode: 0 }
  if (!tab.url.startsWith(PORTAL)) {
    return { stdout: `The active tab is not the Udvash portal: ${tab.url}\n`, stderr: "", exitCode: 0 }
  }
  const path = new URL(tab.url).pathname
  const page = /\/Account\/Login/i.test(path)
    ? "login page (the teacher must log in)"
    : /QuestionDisplay/i.test(path)
      ? "an evaluation page (a script is open)"
      : /Evaluation/i.test(path)
        ? "an evaluation list page"
        : "another portal page"
  return { stdout: `Udvash portal, ${page}.\nTitle: ${tab.title}\nURL: ${tab.url}\n`, stderr: "", exitCode: 0 }
})

export function createWorkspace(): FxWorkspace {
  const bash = new Bash({
    cwd: ROOT,
    env: { HOME: ROOT },
    files: { [`${ROOT}/AGENTS.md`]: AGENTS_MD },
    customCommands: [
      statusCommand,
      navigateCommand,
      gradeCommand,
      scrapeCommand,
      solveCommand,
      submitCommand,
      releaseCommand,
      skipCommand,
      logCommand,
      ...(localStorage.getItem("tutomation-selftest") ? [selftestCommand] : []),
    ],
  })
  // For end-to-end tests: run a workspace command without the model, from the side panel's console.
  ;(globalThis as { tutomation?: unknown }).tutomation = {
    exec: (command: string, timeoutMs?: number) => {
      setCommandDeadline(timeoutMs)
      return bash.exec(command, { rawScript: true })
    },
    fs: bash.fs,
    /** Tests: screenshot a region of the Udvash tab, as `scrape` does. */
    capture: async (rect: { x: number; y: number; width: number; height: number }) => {
      const { captureRegion, portalTab } = await import("./portal")
      return Array.from(await captureRegion((await portalTab()).id, rect))
    },
  }
  return {
    info: { version: 1, root: ROOT, cwd: ROOT, home: ROOT, gitAvailable: false, ephemeral: true },
    // Commands only reach this in-memory workspace and the extension's own site actions.
    permission: "allow-sandboxed",
    async exec({ command, signal, timeoutMs }) {
      setCommandDeadline(timeoutMs)
      const idle = driverBusy()
      try {
        const result = await bash.exec(command, { signal, rawScript: true })
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
      } finally {
        idle()
      }
    },
    async readFile({ path }) {
      return (await bash.fs.exists(path)) ? bash.fs.readFile(path) : null
    },
  }
}
