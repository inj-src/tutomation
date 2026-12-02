# Training dataset

Everything a grade is made of goes into a local Postgres database, to train a
model that grades like the solver (gpt-6.1-terra). It holds real student
scripts: it stays on this machine and is never committed or uploaded.

- **Where:** the `tutomation` database on the local Postgres 18 cluster (port
  5433), reached over its Unix socket with peer authentication, so no password
  is stored. `DATABASE_URL` overrides it. Schema and migrations:
  `packages/dataset` (Drizzle); migrations run on connect.
- **Images:** files on disk, outside the repo, named by the SHA-256 of their
  bytes: `~/.local/share/tutomation/images/ab/ab12….jpg`
  (`DATASET_IMAGES_DIR` overrides it). The `images` table lists each one's
  hash, type, size and path there. A database from before 2 December keeps
  them as base64: `pnpm --filter @repo/dataset move-images` moves them out,
  and migration 0003 will not run until it has.
- **What fills it:**
  - The runs server (`apps/extension/dev/runs-server.ts`, started by `pnpm dev`)
    saves every graded script the dev build sends, and every solve that failed
    (dataset only, no folder). It also saves each decision log line, each
    driver model call with its whole request and reply, each driver log line
    and nudge; the side panel sends the kept decision log and driver calls once
    on start.
  - `pnpm --filter @repo/dataset backfill` imports the `runs/` folders: the
    extension's grades, earlier attempts a re-solve kept (`extension-<time>/`),
    prototype variants (`v3/`) and older captures. Every other file under
    `runs/` (the eval folders, stray figures, `driver-log.jsonl`) goes into
    `files`, and the driver log's lines into `driver_events`. Running it again
    skips what is already saved.

## Tables

| Table | One row per |
|---|---|
| `images` | image, by SHA-256 of its bytes; its file under the images folder in `path` |
| `questions` | portal question key; latest screenshot; the question and sample answer as the page served them (HTML and its font styles) and as Markdown (Bangla in Unicode, maths in TeX) |
| `scripts` | student script for a question; its page images in order |
| `attempts` | grading: model, marks, summary, confidence, flags, marks on the pages with boxes, metrics, tokens, note of a re-solve, git commit, the whole `solution.json` or `result.json` |
| `attempt_images` | annotated page, or image sent in a model request |
| `exchanges` | model request (images as `sha256:<hash>`) and its completed reply, exactly as sent and received |
| `steps` | tool call with its input and result, and the model's text, as the agent saw them |
| `decisions` | decision log line: approve, re-solve or skip; `auto` means yolo approved it, not a person |
| `driver_calls` | driver (fx terminal) model call: timings, tokens, the prompt as sent (images as `sha256:<hash>`), tools and settings, and the reply's text, reasoning and tool calls |
| `driver_events` | driver log line: what it was told and said, each call, each nudge |
| `files` | any other file kept from `runs/`, base64, by its path there |

Attempts before this dataset existed have no `exchanges` or `steps`, and many
lack the model (solution.json recorded it from late November). The prototype's
attempts keep their transcript in `attempts.transcript`. The question's HTML
and Markdown are read from the page from 2 December on, once per question per
side panel session; driver calls before that day have no request or reply.
The first extension traces (2 December, before the fix in `3ebf53f`) have
`exchanges` with only their URL, status and timing: the request and reply
were not read.

## Examples

Terra's grades that a teacher approved in review, with the exact model turns:

```sql
select a.id, a.marks, a.max_marks, e.seq, e.request, e.response
from attempts a
join scripts s on s.id = a.script_id
join decisions d on d.portal_id = s.portal_id and d.question_key = s.question_key and d.at >= a.solved_at
join exchanges e on e.attempt_id = a.id
where a.source = 'extension' and a.model like 'gpt-6.1-terra%' and d.decision = 'approve' and not d.auto
order by a.id, e.seq;
```

An image a request refers to as `sha256:<hash>` is the file at `path`, under
the images folder:

```sql
select mime, path from images where sha256 = '<hash>';
```
