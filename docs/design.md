# Tutomation v3 design

Agent-first assistant for evaluating handwritten scripts on the Udvash teacher
portal. Decisions below were settled on 2026-11-04; site facts live in
[`site.md`](./site.md).

Priority: **make it work and make it accurate first; optimise cost later.**

## Shape

Everything runs inside one WXT browser extension in the teacher's own Chrome
session. There is no server, no Playwright, and no local vision model.

```text
Side panel                           Udvash tab (content script)
┌───────────────────────────┐        ┌─────────────────────────────┐
│ fx terminal (fx-term.wasm) │  msgs  │ site actions (navigate,     │
│  driver: gpt-6.1-terra low │◀──────▶│  scrape, release, skip,     │
│  just-bash workspace with  │        │  submit POST)               │
│  custom commands           │        │ approval dialog (shadcn in  │
│ solver: createFxAgent      │        │  createShadowRootUi)        │
│  (fx-core.wasm), picked in panel    └─────────────────────────────┘
│ codex bridge (lib/codex-bridge.ts)
└────────────┬──────────────┘
             │ AI Gateway protocol → AI SDK doStream, in the extension
             ▼
   chatgpt.com Codex backend, with the teacher's ChatGPT login
```

- The terminal is the real fx TUI via `libfx/browser` `createFxTerminal`,
  following the hospital_v2 print-template editor pattern.
- fx's Wasm terminal only speaks the AI Gateway protocol, so its `fetch` is a
  bridge that answers gateway requests from Codex with `@openai-oauth/ai-sdk`.
  Extension pages may call chatgpt.com directly (host permissions skip CORS),
  so there is no server or local proxy. Tested 2026-11-04.
- ChatGPT sign-in is one click: libfx `startSignIn()` opens OpenAI's login in a
  tab, and the side panel catches that tab's redirect to
  `http://localhost:1455/auth/callback` (the job the "Sign in with ChatGPT"
  helper extension does for hospital_v2), closes it and finishes sign-in. The
  login is kept in `chrome.storage.local`.
- Driver tools are just-bash custom commands, not MCP and not JS tools.
- Commands cannot return images. A command prints
  `[[workspace-image /path.png]]` and the fetch bridge attaches those pixels
  to the next model request.
- The user logs in to the portal. The extension never handles credentials.

## Driver commands

| command | does |
|---|---|
| `navigate [category] [question]` | lists categories, or a category's pending questions, or opens a question's next script |
| `grade` | scrapes and solves the script open in the tab (the teacher's, or the one Submit & Next opened); waits up to 15 s for a tab still loading it (and loads a question's display page again once if the account runs a script of that question the tab does not show), then refuses a page whose script is no longer running |
| `grade <category> <question>` | opens the next script, scrapes it and solves it in one driver turn |
| `scrape [--refresh-ref]` | reads the open script: ids, `MarksPerQuestion`, time left, images written under `/run/<Id>/`; the question/sample-answer image is captured once per question and reused |
| `solve [--note "…"]` | runs the headless solver; prints `{marks, summary, confidence, flags}` |
| `submit` | the approval dialog (skipped for clean grades in yolo mode), then the portal submit; prints SUBMITTED and what the portal opened next, re-solve, skipped, or STOP when the portal did not confirm (in yolo mode NOT CONFIRMED instead: the script is never sent again, is listed for the teacher, is let go if still open, and the batch carries on) |
| `release` | lets the running script go: the page's own Exit button when the tab shows it, else the portal's "switch without completing" call, after which the tab is taken back to the list (the page would still look open) |
| `skip "<reason>"` | Exit plus add the script `Id` to the session skip list |
| `log` | prints `log.jsonl` |

The driver's instructions live in the workspace `/AGENTS.md`.

Categories go by their list number. Questions go by the exam's own label as
the portal shows it, lower-cased (`U2-Q16` is `u2-q16`), with `-en`/`-bn`
added only when both versions of a label are pending. The bare question number
(`16`, `q16`) works when exactly one entry has it; otherwise the command
lists the matches. An earlier listing numbered questions by row next to a
separate question column, and the driver graded the wrong question when the
teacher said "question 3". `grade` and `navigate` fetch the question list
themselves when it was not shown yet. A script
skipped this session that the portal hands back is let go again at once, so
it never blocks the account.

Commands write through the workspace's own file system: just-bash refuses a
command's `ctx.fs` once that command has answered, and grading that runs past
fx's command deadline writes its result after that.

### Driver eval

`pnpm --filter extension eval:driver` runs the real `AGENTS.md` and workspace
commands on the driver model against a scripted portal (`apps/extension/eval/`):
18 scenarios (by name, cold numbers, login page, another script running, the
same script left open, low confidence, wrong question, late result, re-solve,
skip, handed-back skip, a 4-script batch, yolo mode, an unconfirmed submit (and one in yolo mode),
online-written, nothing pending, tab not ready, a tab slow to show the next script in a yolo batch, Bangla). The fake portal uses
real-style labels (`U2-Q5`, with a version) and does "Submit & Next" as the
live portal does: the next script of the question opens and locks at once.
Nothing reaches Udvash. `DRIVER_MODELS`, `REPEATS` and `ONLY` pick what runs;
reports go to `runs/driver-eval/`. On 2026-11-26, after the fixes above:
gpt-6.2-sol low 45/45, gpt-6-luna low 44/45 (before: 34/45 and 28/45). With
the real submit and the batch, yolo and unconfirmed scenarios: gpt-6.2-sol
low 18/18.

Since 2026-11-29 the fake portal also copies the live portal's flaws: the
running check names only exam, subject and set; the "switch without completing"
call leaves the tab on a script that only looks open; a submit from such a page
is refused and a new script handed out. Seven scenarios cover them
(back-to-back, in-a-row, stale tab, a script of another question of the same
exam running, a stale page beside a running sibling, the script let go while
its review is open). `eval:driver` runs the cases in parallel
(`eval/parallel.mjs`: `JOBS` processes, default 6, each a `SHARD=k/n` of the
cases with its own module state) and merges the reports; one run of all 25
takes about 1.5 minutes instead of 7. `eval:driver:serial` runs them in one
process.

### Live portal state

Every command starts from `observePortal()`, which reads the tab and the
account's running check together: login, idle, stale (the tab shows a script
that is not running), open (the tab shows the running script), or elsewhere (a
script runs that the tab does not show). `status` prints it. The open script
the side panel remembers is only trusted while the portal agrees: `solve` and
`submit` check it first, and `submit` checks it again just before sending,
since the review can take minutes. The script's tab is pinned when it is
opened; its review follows that tab (shown again after a reload, ended if the
tab moves to another script or closes) and nothing else can be opened or
released while it waits. A late grading result is dropped if its script is no
longer open, and letting a script go drops its queued messages.

The running check's full reply names the question (from its nested detail
object) and the student, so "open" means the same question and the same
student. A key the portal gives only in part still matches on the parts it has
(the `partial-running` scenario keeps that path tested).

### Hard stops

The driver stops, explains in the terminal, and waits for the user when:

1. the tab lands on the login page;
2. a running evaluation exists for a different entry (it may `release` it);
3. the open page's student id or page count differs from what was solved;
4. the solver reports low confidence (flags never stop it: they describe the
   script, and work that is missing or unreadable simply earns nothing; a
   solution saved under the older marking of a blank or rejected answer is
   graded again, never submitted);
5. marks fall outside `0…MarksPerQuestion`;
6. any tool error it cannot explain.

A script that is too risky to grade is skipped. If the site hands back a
skipped script, the driver moves to the next entry instead of looping.

## The lock

Udvash allows one running script per account. **We never bypass it.**
Throughput comes from a fast solve, not parallel scripts. Each script gets one
solver run that sees all of its pages.

## Evaluation window

The page code only enforces a 5-second minimum before Submit (`EvaluationTime`
is seconds; see `site.md`). The "submits stop saving after 5 minutes" belief
was an assumption, so there is no cutoff. Instead:

- solutions are cached by script `Id`, so a reopened script is not re-solved;
- after posting, `submit` checks the portal's confirmation (`redirectMsg=SuccessFully Update`,
  or `msg=All Question evaluation completed…` for a question's last script); without it
  the script is listed as NOT CONFIRMED, never sent again, and the batch carries on.

## Solver

A fresh headless `createFxAgent` per script, on the GPT model and effort the
teacher picks in the side panel header (`lib/settings.ts`, default `gpt-6.1-terra`
medium; read for every script, so a change applies to the next one),
running in the side panel with libfx's own `codex` provider and the teacher's
ChatGPT login (works from an extension page; verified live). Against
gpt-6.2-sol low on the last 50 graded scripts (2026-11-29), terra medium gave
the same marks on 47/50 at about a third of the cost and ~30% faster. `SolverModel`
(`packages/annotate/src/models.ts`) can instead route it through the local CLI
proxy (OpenAI Chat Completions, effort as a model-name suffix). Gemini 4
Hydrogen (high) was tried that way on 2026-11-25: much more specific comments,
about 2× slower; its commenting pattern was then written into the solver prompt
(one comment per lost point, naming the sample answer's missing item; circle
and correct wrong words; ticks on the points that earned marks). The solver's page
state and tools live in `packages/annotate/src/solver.ts` behind a small canvas
`Platform`, shared by the Node prototype (`@napi-rs/canvas`) and the extension
(`OffscreenCanvas`). Defaults: `snap` on, `previewGrid` off. Its first prompt
holds the question/sample-answer image (PNG, first, so the prompt prefix is the
same for every script of a question) and every script page (limit 8 images,
6 MiB). Pages the model reads are JPEG (quality 0.82): as PNG, a 4-page script's
request grew past fx's size limit by the 4th turn and fx silently dropped the
oldest image, the sample answer (found 2026-11-25). Its JS tools:

| tool | does |
|---|---|
| `rotate(page, 90/180/270)` | the model decides orientation; returns the upright page with the grid |
| `zoom(page, x1, y1, x2, y2)` | returns that region with a finer grid, still in page units |
| `annotate(page, marks[], preview?)` | sets the page's marks; returns text only, or the rendered page when asked; refused for a comment whose maths does not typeset |
| `preview(page)` | returns the rendered page exactly as it would be submitted |
| `finish(marks, summary, confidence, flags)` | ends the run; refused if marks are out of range, no page has a mark, or the scores do not add up; refused once for a total off the 0.5 grid; re-checks every comment's maths |

The solver usually annotates every page and finishes in one reply.

### Coordinates: grid plus ink snapping

- Pages the model reads carry a thin cyan grid at about 35% opacity, labelled
  0–100 on all four edges, lines every 10 and faint lines every 5. Marks are
  given in those units. The grid is never on the submitted image.
- **Ink snapping** tightens each mark to the student's ink inside the model's
  box plus about one grid cell of margin:
  1. adaptive threshold: a pixel is ink when clearly darker than its local
     neighbourhood (handles shadows and show-through from the back page);
  2. ignore red pixels (printed margins, our own marks) and tiny specks
     (watermark dots, noise);
  3. join ink into strokes; keep strokes whose centre lies inside the model's
     box;
  4. if the snapped box shrinks, grows, or moves too much, keep the model's
     box unchanged;
  5. underlines follow the writing (below); circles wrap the snapped
     box; ticks and crosses go at its right end, stepping aside if they would
     cover much of another red mark (a slight touch is fine); comments are not
     snapped but placed in the nearest blank area so they never cover
     handwriting.
- **Underlines follow the writing.** Inside the snapped box, lines of writing
  are read along the page's tilt (the tilt, within 10°, whose row profile has
  the sharpest peaks; level for boxes less than 4× wider than tall). Each line
  the model's box covers gets its own underline, fitted to the bottom of its
  ink, so a line written uphill or downhill gets a tilted underline. The
  underline then keeps to the gap under the line: where the next line's
  writing rises close, it bends up into the middle of the gap, and where the
  lines touch the pen lifts over the contact. A stroke counts as this line's
  own (a descender, a detached ু) down to most of a line height below it, so
  descenders are crossed but the next line is not. A wide gap between words
  breaks the underline too, and a long one sometimes gets a pen lift in the
  middle. The hand's sag and drift are capped at one pen width, so a long
  underline cannot wander into the line below; a final check redraws it
  without them if they would cross writing the path avoids. Slivers of the
  line above or below, and drawn arrows, fraction bars and ruled lines (a
  heavy row or two with little around it) get no underline.
- **Crowded pages.** With no blank paper near it, a comment first tries a
  narrower wrap (down to a side margin) and a font 15% smaller. Text that still
  crosses writing (more than 0.5% of its box) is outlined in the colour of the
  paper round it, so it stays readable without a visible border. The outline
  costs about 1 ms a page.
  If its best spot still overlaps another mark, or more than 2.5% of its box is
  writing (`CROWDED`; clean comments cover under 1%, ones written over a line
  3–8%), the page is extended instead, as Udvash's own editor does: white space
  is added below the page and treated as more of the same paper, with no
  numbers or markers: each such comment goes under the column of its writing
  (a next step from the writing's left edge), as high as it fits beside the
  others, in the order the writing comes. The taller page is what is
  submitted (the portal reads its real size from the JPEG).
- **Background** around the photo (the desk, a laptop, a dark frame) is found
  as whole neighbourhoods much darker than the paper. Text never goes there:
  red on a dark desk cannot be read.
- **Scores** go where they plainly belong to their part: in the left margin
  beside its first line, else in the free space just under its last line, else
  beside a lower line; above the part only as a last resort. A spot squeezed
  between lines, or with another answer's writing beside it, loses to open
  paper. A spot level with another graded part is avoided, since it would read
  as that part's score. Scores stay half a font size inside the page and keep
  half a line of clear paper round each other.
- **Size.** Text, pen width and tick, cross and oval sizes scale with the page:
  sized for an 800-px-wide page and scaled by width (pages are shown at the
  width of their frame). A short strip of a line or two is drawn up to a quarter
  smaller, since it has little blank paper.

### A/B flags

Kept until the prototype shows a winner:

- `snap`: on / off;
- `previewGrid`: show the grid on `preview` images, or show exactly the
  submitted image.

### Marking rules

Carried over from v1, to be refined later:

- numbers written as `01`, not `1`;
- comments are in the script's version, the language the question is printed in
  (a Bangla-version script gets Bangla comments even where the student wrote only
  formulas), never contain an em or en dash (the prompt forbids them and
  `plainDashes` turns any that slip through into " - "), specific about what is wrong or missing (no word limit; one point each),
  attached to the student's own lines, and wrapped when long; they may copy wording
  from the sample answer or quote the student;
- process right, result wrong (a calculation slip, a misspelt name): the process
  keeps its marks; only the result loses them;
- a result printed in the question ("prove that", "দেখাও যে") earns nothing
  for being written down: if the working breaks and the given result still
  appears at the end, it was copied, so it gets no marks and no tick (on
  2026-11-29 a broken derivation got 1/2.5 for its copied conclusion; with
  the rule, 0 in three re-grades);
- underline wrong lines or portions, circle wrong words or formulas, tick
  correct portions where useful; mix freely. No crosses: Udvash's teachers
  don't use them, so the solver's tool no longer offers one (the renderer still
  draws them for old results);
- comments read like a busy examiner's margin notes: only the expected term,
  item or value (`পাতিত পানি কাই`, `x = 0, ½`), never a sentence and never
  words that just say it is missing or wrong (`উল্লেখ নেই`, `লেখা হয়নি`);
- maths comments are equations, not sentences: a step is named in maths
  (`$(ii) \times 2 + (i) \Rightarrow ...$`) and chained with `\Rightarrow`;
  the only words are connectors the sample answer uses (অথবা, or);
- maths: a complete but wrong answer gets one mark on the critical line where
  it first goes wrong, with that line corrected; an unfinished one gets only its
  one next step (and the final result when missing), continuing the student's
  own method, as a `next` comment, never the rest of the solution. `annotate`
  sends back any comment over 2 lines or 3 formulas (`commentTooLong`; on
  2026-11-29 a near-blank answer got a 4-line derivation), counting comments
  with nearly the same box (overlap at least 60% of their union) as one; a
  circled word's correction inside a commented line stays separate (the solver then split the
  derivation over four). A comment never repeats a line the student already
  wrote correctly: only the wrong part is marked, and an unjustified jump gets
  the step that should have come next. `nextLineSpot` puts
  it on the blank paper just below the last written line, from its left edge;
  past 40% of the page height down it only takes spots with no line of
  writing between them and that line (a ruled margin line does not count). The solver's own line breaks are kept and a line of
  working is never split;
- maths in a comment is LaTeX between single dollar signs (`$\frac{1}{2} g t^2$`,
  chemistry in `$\ce{...}$`), words and Bangla outside them. It is typeset
  by MathJax (mathjax-full, TeX to SVG with no font cache) and the glyph
  outlines are drawn as canvas paths, so no maths font is needed in Node or
  the browser. It cannot reach the page broken: `annotate` typesets every
  formula and sends back one that fails (unclosed `$`, unknown command, LaTeX
  outside the dollars, Bangla inside them; `commentProblems` in
  comment-text.ts), `finish` checks them all again, a formula wider than the
  page is shrunk to fit, and anything that still fails while drawing is
  written as plain text. A minus sign (−) is quietly turned into a hyphen;
- a blank script (nothing written, or only the question number and stray
  marks) gets 00 and one comment with the key line(s) of the sample answer,
  flagged `blank`; `finish` refuses a blank script without them. Yolo submits
  it like any clean grade;
- a part left unattempted (blank, or just its label) gets no mark at all, not even
  `00`: its 0 is implied;
- exactly one score per script, the total, even when the question has lettered
  parts or several mark-distribution points (`finish` rejects more than one);
- every score is underlined by hand, rising slightly to the right, in one of four
  styles (straight, swoosh, double, flick; `scoreLineStrokes`);
- circled words get one of four hand-drawn rings, mixed across the page (once
  round, twice round, left open, lopsided with a tail; `ovalStroke`), always
  wide enough that the word stays inside.

Udvash's rules for answers rejected on sight (`packages/annotate/src/rules.ts`
holds the exact comments, and `finish` checks them word for word):

| Case | Marks | Comment | Flag |
| --- | --- | --- | --- |
| Answer to another question | `strike` | in-branch: "প্রশ্নের ক্রমানুসারে উত্তর করবে" / "Answer according to the question order."; online: "প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে" | `wrong-question` |
| PDF, screenshot, typed answer, picture | `strike` | "প্রশ্নের লিখিত উত্তরপত্র আপলোড করবে" / "The answers should be handwritten." | `not-handwritten` |
| Completely irrelevant picture or writing | `strike` | "অপ্রাসঙ্গিক" / "Irrelevant" | `irrelevant` |
| Page in one flat colour (upload fault) | 00 if no page can be graded | "Please Contact with-01313368707/01713236955" | `upload-error` |

The flat-colour page is found in code (`isSingleColour`), not by the model:
the comment is placed for it, and the solver is told to leave that page alone.
SAQ scripts count as in-branch (scanned paper), online-written as phone photos.
A rejected answer carries only the diagonal strike and the comment: no score
on the page (`finish` refuses one). Its 0 goes in Obtained when it is
submitted.

## Approval and submit

`submit` sends the review to a shadcn dialog injected into the Udvash page
(WXT `createShadowRootUi`; Radix portals into the shadow root) and blocks until
the teacher decides:

- question/sample answer and the annotated script side by side;
- the solver's marks, confidence and flags (read-only);
- **Approve**, **Re-solve** (the driver asks the teacher what was wrong and runs
  `solve --note`), and **Skip** (releases the script and adds it to the skip list).

**Yolo mode** is a switch in the side panel header (`chrome.storage.local`).
With it on, `submit` approves a grade without the dialog, but only a clean
one: marks within range, confidence at least 0.6, no flags, and not a re-solve
the teacher asked for. Anything else still shows the dialog. The driver can read the mode but has no command to
change it. The decision log marks such entries `auto`.

The pending review lives in `chrome.storage.session`; closing the dialog keeps
it, and the side panel's **Review pending** button reopens it.

**Submitting (since 2026-11-26).** On approval the content script does what
the page's own "Submit & Next" does once its checks pass:
- it puts each annotated page (JPEG data URL) into that page's `AnnotationImage`
  field, matched by the slider id the field carries as its class;
- it sets `Marks` and `FormSubmitText`;
- it calls the form's native `submit()`.

The page's own button cannot be used because it insists on an annotation drawn
in its own editor.

The marks and page bytes are read once, before the dialog opens, and exactly
those are submitted. A later re-solve cannot change what was approved. Each
page is matched to its field by the image URL it was made from, not by
position. A script is sent at most once per session: after the page accepts
it, it counts as sent, confirmed or not. Skip and the handed-back check let go
of one named script only.

Known gap: the extension does not detect the teacher submitting the same script
by hand from a second tab. The side panel waits for the tab's navigation and reads
`redirectMsg`.

The portal then has already opened, and locked, the next script of the same
question. `submit` says so: within the teacher's request the driver runs `grade` on it at
once; when the request is done it stops and leaves that script open, so the
teacher checks back to back as with the portal's own Submit & Next. The driver
never releases on its own, only when the teacher asks. The first live submit (one Chemistry-II script, approved by the teacher)
confirmed all of this; see `site.md`.

The agent has no other path to the portal: just-bash has no network
(`curl`/`wget` are not registered), and fx's own fetch only reaches the model
bridge.

## Persistence

- The fx terminal session is saved in IndexedDB and resumes when the panel
  reopens.
- Each graded script (question, pages, `solution.json`, annotated pages) is
  kept in IndexedDB, the newest 200. The dev build also sends it to the runs
  server (`apps/extension/dev/runs-server.ts`, Hono on 127.0.0.1:8732), which
  starts and stops with `pnpm dev` through WXT's server hooks and writes it to
  `runs/` in the capture format, so `pnpm --filter @repo/annotate prototype`
  can re-run the solver on it. A re-solve replaces that script's folder.
  Production builds send nothing.
- Each reviewed script appends an entry to the decision log (`chrome.storage.local`):
  `Id`, entry, the solver's marks, decision, confidence, flags, duration,
  whether the portal confirmed it (`submitted`), yolo (`auto`), and how long
  the script was open.

## Layout

```text
apps/extension/      WXT: side panel (fx terminal) and content script
packages/annotate/   grid, ink snapping, rotation, rendering over ImageData
docs/                design.md, site.md
```

## Build order

1. Scaffold this layout.
2. Auto-login helper for agent testing in the T3 browser only.
3. Annotation prototype on saved `runs/` images, A/B on `snap` and
   `previewGrid`.
4. Side panel fx terminal through the in-extension Codex bridge.
5. `navigate`, `scrape`, `release`, `skip` against the live site.
6. `solve` with the headless solver and the prototype's annotate code.
7. Approval dialog and `submit`; the first real submission is done by the
   user.

## Screenshots without the debugger

`scrape` photographs the question and sample answer by scrolling them into
view one screen at a time, taking `chrome.tabs.captureVisibleTab` shots
(about two per second, Chrome's limit) and stitching them; pinned and
overlapping page elements are hidden first and the teacher's scroll position
is restored. This replaced a Chrome-debugger screenshot, which showed a
"being debugged" bar. `captureVisibleTab` accepts no per-site permission, so
the manifest has `<all_urls>`; content scripts still run only on the portal.
The Udvash tab must be the visible tab during `scrape`; it is brought to front.

## Driver link (dev build)

The dev side panel logs what the driver runs and says (`command`, `result`,
`user`, `reply`, `typed`) to `runs/driver-log.jsonl` through the runs server, and
polls it every 5 s for nudges: one line posted to `POST /driver/nudge` (with the
header `x-tutomation-nudge: 1`) is typed into the terminal as the teacher would
type it. A local watcher uses this to keep a long yolo batch going when the
driver stops over something trivial. Web pages cannot reach it: a web origin or
a foreign Host is refused, and the custom header needs a CORS preflight the
server never answers. The production build has neither.

