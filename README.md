# Tutomation

A Chrome extension that grades handwritten exam scripts on the Udvash teacher
portal. The teacher opens the portal, opens the Tutomation side panel and says
what to grade ("grade U2-Q3, keep going until it runs out"). The assistant then
opens each script, reads the question, the sample answer and the student's
pages, marks and annotates them the way a teacher would, and submits them
through the portal's own Submit & Next. One script at a time, in the teacher's
own logged-in browser.

## What the teacher sees

1. **Ask.** In the side panel, type a request in plain words: a question, a
   number of scripts, or "keep going".
2. **Grading.** For each script the assistant reads the question and sample
   answer once per question, then the student's pages, and writes on them:
   ticks on the points that earned marks, a short comment for each lost point
   naming what the sample answer has and the student missed, corrections of
   wrong words, and the score.
3. **Review.** A review window opens on the portal page: the question and
   sample answer beside the marked script, with the marks and the grader's
   confidence. The teacher chooses **Approve**, **Re-solve** (with a note
   saying what was wrong) or **Skip**.
4. **Submit and next.** Approved marks and the marked pages go into the
   portal's own form, exactly as if the teacher had drawn them in the portal's
   editor. The portal opens the next script of the question, and the loop goes
   on.

With **yolo mode** on (a switch in the side panel, the teacher's choice), a
confident, clean grade is submitted without the review window. Anything
uncertain still waits for the teacher.

## How a script flows

```mermaid
flowchart LR
  T["Teacher<br/>asks in the side panel"] --> D["Driver<br/>picks the question, runs the loop"]
  D --> O["Portal tab<br/>opens the next script"]
  O --> S["Scrape<br/>question, sample answer, pages"]
  S --> G["Grader<br/>reads, marks, annotates"]
  G --> R{"Review<br/>or yolo"}
  R -- Approve --> P["Portal form<br/>marks + marked pages"]
  R -- Re-solve --> G
  R -- Skip --> O
  P -- "Submit & Next" --> O
```

## What it will never do

- **Get around the portal's one-script lock.** Udvash lets an account hold one
  open script at a time. Tutomation works inside that rule: speed comes from a
  fast grade, not from opening scripts in parallel.
- **Send a script twice.** A script counts as sent once the portal page takes
  it. If the portal does not confirm a submit, the script is listed for the
  teacher and never sent again.
- **Handle passwords.** The teacher logs in to the portal. The extension only
  works in a tab where they are already logged in.
- **Stop for small things.** A script that is already graded or taken by
  someone else, a tab that is slow to answer, or a dropped network call is
  passed over and the batch goes on. It stops only for the login page, a
  script of another question holding the account, or the same error twice
  in a row.

## In use

From 4 November to 6 December 2026 it graded and submitted **6,446 scripts**
across 27 questions on the live portal, at a median of about **12 seconds per
script** and up to **342 scripts an hour**. In a side-by-side check on 50
graded scripts, the default grader gave the same marks as a much larger model
on 47.

## How it works (technical)

Everything runs inside one [WXT](https://wxt.dev) browser extension in the
teacher's Chrome. There is no server, no browser automation tool and no local
vision model.

| Part | What it is |
|---|---|
| **Side panel** | A real [fx](https://www.npmjs.com/package/libfx) terminal compiled to WebAssembly. The *driver*, a small fast model (`gpt-6.1-terra`, low effort), reads the teacher's request and runs the portal through a handful of shell commands. |
| **Commands** | `navigate`, `grade`, `submit`, `batch <n>`, `release`, `skip`, `status`, `log`. `batch` runs the open → grade → submit → next loop by itself, so the driver is only needed when a batch ends. |
| **Content script** | Runs on the portal page: reads the script (ids, marks, time, page images), shows and photographs the question and sample answer, opens the review window, and fills and submits the portal's own form. |
| **Grader** | A fresh headless fx agent per script (`gpt-6.1-terra`, medium effort by default; selectable in the panel). Its first prompt holds the question/sample-answer image and every page. Its tools are `rotate`, `zoom`, `annotate`, `preview` and `finish`, and `finish` refuses marks that are out of range or don't add up. |
| **Annotation** (`packages/annotate`) | Pages carry a 0–100 grid the grader places marks on. Each mark is then snapped to the student's actual ink, and the ticks, comments (with typeset maths) and score are drawn onto the page. The grid never reaches the submitted image. |
| **Models** | The grader and driver call OpenAI's Codex backend directly from the extension with the teacher's ChatGPT sign-in (one click, kept in the extension's storage). |
| **Question photo** | Drawn by the page itself, so grading keeps working with the screen off, the window minimised or another tab in front. A screenshot is the fallback. |

Graded scripts and decisions are kept in the extension. The development build
also writes each run to `runs/` and to a local Postgres dataset for tuning the
grader. That data holds real student scripts, so it stays on the machine and
is never committed. Production builds keep no copy outside the extension.

### Repository

```text
apps/extension/      the WXT extension: side panel, content script, commands, grader
packages/annotate/   grid, ink snapping, rotation and drawing of the marks
packages/dataset/    the local Postgres grading dataset (schema, import)
docs/                design, portal reference, dataset
```

- [`docs/design.md`](docs/design.md): how it is built and why.
- [`docs/site.md`](docs/site.md): what we know about the Udvash portal pages.
- [`docs/dataset.md`](docs/dataset.md): the grading dataset.

### Develop

```bash
pnpm install
pnpm --filter extension dev     # dev build with the runs server; loads in Chrome
pnpm --filter extension build   # production build: load apps/extension/.output/chrome-mv3 unpacked
pnpm test                       # all tests (the portal is faked; nothing goes live)
pnpm typecheck && pnpm lint
```

Open the side panel with the toolbar icon or **Alt+Shift+G**, sign in with
ChatGPT once, log in to the portal in a tab, and ask.

## Limits

- Short-answer (SAQ) categories only.
- Chrome only.
- It reads the portal's pages as they are today: a change to the portal's
  forms needs a matching change here.
