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
│  driver: gpt-6.2-sol       │◀──────▶│  scrape, release, skip,     │
│  just-bash workspace with  │        │  submit POST)               │
│  custom commands           │        │ approval dialog (shadcn in  │
│ solver: createFxAgent      │        │  createShadowRootUi)        │
│  (fx-core.wasm), gpt-6.2-sol        └─────────────────────────────┘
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
| `navigate [category] [entry]` | lists categories, or a category's entries, or opens an entry's next script |
| `grade <category> <entry>` | opens the next script, scrapes it and solves it in one driver turn |
| `scrape [--refresh-ref]` | reads the open script: ids, `MarksPerQuestion`, time left, images written under `/run/<Id>/`; the question/sample-answer image is captured once per question and reused |
| `solve [--note "…"]` | runs the headless solver; prints `{marks, summary, confidence, flags}` |
| `submit` | opens the approval dialog and blocks; prints `submitted`, `resolve`, `skipped` or `not-saved` |
| `release` | sends Exit for whatever script is running (the site's own Exit) |
| `skip "<reason>"` | Exit plus add the script `Id` to the session skip list |
| `log` | prints `log.jsonl` |

The driver's instructions live in the workspace `/AGENTS.md`.

### Hard stops

The driver stops, explains in the terminal, and waits for the user when:

1. the tab lands on the login page;
2. a running evaluation exists for a different entry (it may `release` it);
3. the open page's student id or page count differs from what was solved;
4. the solver reports low confidence or flags blank, unreadable, or wrong-question;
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
- after posting, `submit` checks the save actually happened (next script or no
  running script, pending count dropped) and otherwise reports `not-saved`.

## Solver

A fresh headless `createFxAgent` on `gpt-6.2-sol` (effort low) per script,
running in the side panel with libfx's own `codex` provider and the teacher's
ChatGPT login (works from an extension page; verified live). `SolverModel`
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
| `annotate(page, marks[], preview?)` | sets the page's marks; returns text only, or the rendered page when asked or when a comment had to cover writing (then it asks for that comment shorter) |
| `preview(page)` | returns the rendered page exactly as it would be submitted |
| `finish(marks, summary, confidence, flags)` | ends the run; refused if marks are out of range, no page has a mark, or the scores do not add up; refused once while a comment still covers writing |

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
  If more than 2.5% of a comment's box is writing (`CROWDED`), the solver is
  sent back once to shorten it to about 6 words, merge it or drop it. Measured
  2026-11-25: clean comments cover under 1%, ones written over a line 3–8%.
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
  `plainDashes` turns any that slip through into " - "), specific about what is wrong or missing (usually 2–6 words, up to ~12),
  attached to the student's own lines, and wrapped when long; they may copy wording
  from the sample answer or quote the student;
- process right, result wrong (a calculation slip, a misspelt name): the process
  keeps its marks; only the result loses them;
- underline wrong lines or portions, circle wrong words or formulas, tick
  correct portions where useful; mix freely.
- a part left unattempted (blank, or just its label) gets no mark at all, not even
  `00`: its 0 is implied;
- one score per lettered part; a question without lettered parts gets one score,
  never one per mark-distribution point;
- every score is underlined by hand, rising slightly to the right, in one of four
  styles (straight, swoosh, double, flick; `scoreLineStrokes`);
- circled words get one of four hand-drawn rings, mixed across the page (once
  round, twice round, left open, lopsided with a tail; `ovalStroke`), always
  wide enough that the word stays inside.

Udvash's rules for answers rejected on sight (`packages/annotate/src/rules.ts`
holds the exact comments, and `finish` checks them word for word):

| Case | Marks | Comment | Flag |
| --- | --- | --- | --- |
| Answer to another question | `strike`, 00 | in-branch: "প্রশ্নের ক্রমানুসারে উত্তর করবে"; online: "প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে" | `wrong-question` |
| PDF, screenshot, typed answer, picture | `strike`, 00 | "প্রশ্নের লিখিত উত্তরপত্র আপলোড করবে" / "The answers should be handwritten." | `not-handwritten` |
| Completely irrelevant picture or writing | `strike`, 00 | "অপ্রাসঙ্গিক" / "Irrelevant" | `irrelevant` |
| Page in one flat colour (upload fault) | 00 if no page can be graded | "Please Contact with-01313368707/01713236955" | `upload-error` |

The flat-colour page is found in code (`isSingleColour`), not by the model:
the comment is placed for it, and the solver is told to leave that page alone.
SAQ scripts count as in-branch (scanned paper), online-written as phone photos.

## Approval and submit

`submit` sends the review to a shadcn dialog injected into the Udvash page
(WXT `createShadowRootUi`; Radix portals into the shadow root) and blocks until
the teacher decides:

- question/sample answer and the annotated script side by side;
- the solver's marks, confidence and flags (read-only);
- **Approve**, **Re-solve** (the driver asks the teacher what was wrong and runs
  `solve --note`), and **Skip** (releases the script and adds it to the skip list).

The dialog is a dev-mode check only: in production the driver submits without it.

The pending review lives in `chrome.storage.session`; closing the dialog keeps
it, and the side panel's **Review pending** button reopens it.

**`submit` is a stub (2026-11-04).** Approve records the decision and sends
nothing to the portal; the driver is told to stop. The agent has no other path
to the portal: just-bash has no network (`curl`/`wget` are not registered) and
fx's own fetch only reaches the model bridge. The real submission will mirror
the portal's form POST (`/Teacher/SaqEvaluation/ExamSaqEvaluationOrExit`, the
annotated JPEG as `data:image/jpeg;base64,…` in `AnnotationImage`, see
`site.md`) and is enabled deliberately, with the first real submission done by
the teacher.

## Persistence

- The fx terminal session is saved in IndexedDB and resumes when the panel
  reopens.
- Each reviewed script appends an entry to the decision log (`chrome.storage.local`):
  `Id`, entry, the solver's marks, decision, confidence, flags, duration.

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
