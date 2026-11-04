import { Bash, defineCommand } from "just-bash/browser"
import type { FxWorkspace } from "libfx/browser"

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

More commands (\`navigate\`, \`scrape\`, \`solve\`, \`submit\`, \`release\`, \`skip\`, \`log\`)
are being added.

## Rules

- Udvash allows one running script per account. Never try to get around it.
- The teacher logs in. If the tab is on the login page, stop and ask them to.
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
    customCommands: [statusCommand],
  })
  return {
    info: { version: 1, root: ROOT, cwd: ROOT, home: ROOT, gitAvailable: false, ephemeral: true },
    // Commands only reach this in-memory workspace and the extension's own site actions.
    permission: "allow-sandboxed",
    async exec({ command, signal }) {
      const result = await bash.exec(command, { signal, rawScript: true })
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
    },
    async readFile({ path }) {
      return (await bash.fs.exists(path)) ? bash.fs.readFile(path) : null
    },
  }
}
