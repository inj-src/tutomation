# Tutomation

An AI assistant that grades handwritten exam scripts on the Udvash teacher
portal. It reads the question, the sample answer and the student's pages,
marks and annotates them the way a teacher would, and submits them through the
portal's own Submit & Next, in the teacher's own browser.

## See it work

https://github.com/user-attachments/assets/9945e88d-670b-4787-93a6-aef19f80269d

A real batch on the live portal (1:23): the assistant opens a question, grades
each script, shows the review window and submits.

## In numbers

From 4 November to 6 December 2026, on the live portal:

| | |
|---|---|
| Scripts graded and submitted | **6,446** across 27 questions |
| Time per script | **12 seconds** (median, open to submitted) |
| Best hour | **342 scripts** |
| Submitted with no human review | **99%** (6,367 of 6,446) |

The other 79 went through the teacher's review window. In a side-by-side check on 50 scripts,
the default grader gave the same marks as a much larger model on 47.

### What it costs

| | Paying OpenAI per use | ChatGPT Plus subscription |
|---|---|---|
| Cost to grade 1,000 scripts | $5.40 | **about $0.43** |
| Scripts graded for $20 | about 3,700 | **about 46,000** |

Most of these runs used a ChatGPT Plus subscription ($20 a month), which
includes about $250 worth of usage at OpenAI's per-use prices. That makes each
script about 12 times cheaper.

Built into Udvash's own system, with an official agreement with an AI provider
and scripts read straight from Udvash's storage, these numbers can go lower
still.

## How it works

```mermaid
flowchart LR
  T["Teacher<br/>asks in the side panel"] --> D["Assistant<br/>runs the loop"]
  D --> O["Portal<br/>opens the next script"]
  O --> G["Grader<br/>reads, marks, annotates"]
  G --> R{"Yolo on and<br/>confident?"}
  R -- yes --> P["Portal<br/>Submit & Next"]
  R -- no --> V["Teacher review<br/>Approve, Re-solve or Skip"]
  V --> P
  P --> O
```

1. **Ask.** In the side panel, the teacher types what to grade: a question, a
   number of scripts, or "keep going".
2. **Grade.** For each script the grader writes on the pages: ticks on the
   points that earned marks, a short comment for each lost point, corrections,
   and the score.
3. **Submit.** A confident, clean grade is submitted at once (the teacher's
   "yolo" switch). Anything else opens a review window beside the sample answer.
   The marked pages go into the portal's own form, as if drawn in its editor.

**Safeguards.** It never gets around the portal's one-script-at-a-time lock,
never sends a script twice, and never handles passwords: the teacher logs in.
A script that is already graded or taken, or a slow tab, is passed over and the
batch goes on.

## Technical details

Everything runs inside one [WXT](https://wxt.dev) Chrome extension. There is
no server and no browser automation tool.

| Part | What it is |
|---|---|
| **Side panel** | An [fx](https://www.npmjs.com/package/libfx) terminal in WebAssembly. A small fast model (`gpt-6.1-terra`, low effort) reads the teacher's request and runs the portal through shell commands: `navigate`, `grade`, `submit`, `batch <n>`, `release`, `skip`, `status`. |
| **Content script** | On the portal page: reads the script, photographs the question and sample answer, shows the review window, and fills and submits the portal's form. |
| **Grader** | A fresh headless fx agent per script (`gpt-6.1-terra`, medium by default). Tools: `rotate`, `zoom`, `annotate`, `preview`, `finish`; `finish` refuses marks that are out of range or don't add up. |
| **Annotation** (`packages/annotate`) | The grader places marks on a 0–100 grid; each mark is snapped to the student's ink, then drawn. The grid never reaches the submitted image. |
| **Models** | Called directly from the extension with the teacher's ChatGPT sign-in. |

**Cost detail.** A script uses about 8,200 input tokens (4,500 of them cached)
and 290 output, at `gpt-6.1-terra` prices of $1 per million input, $0.05 per
million cached and $5 per million output: $4.66 per 1,000 scripts for grading
and $0.74 for the assistant.

```text
apps/extension/      the extension: side panel, content script, commands, grader
packages/annotate/   grid, ink snapping, rotation and drawing of the marks
packages/dataset/    local Postgres grading dataset (stays on the machine)
docs/                design.md, site.md (the portal), dataset.md
```

```bash
pnpm install
pnpm --filter extension dev     # dev build; load it in Chrome
pnpm --filter extension build   # production: load apps/extension/.output/chrome-mv3 unpacked
pnpm test                       # all tests (the portal is faked)
```

Open the side panel with **Alt+Shift+G**, sign in with ChatGPT once, log in to
the portal, and ask. Limits: short-answer (SAQ) questions only, Chrome only.
