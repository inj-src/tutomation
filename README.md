# Tutomation

Agent-first browser extension that helps evaluate handwritten scripts on the
Udvash teacher portal. An fx terminal in the side panel drives the site; a
solver agent grades and annotates; the teacher approves every submit.

See [`docs/design.md`](docs/design.md) for how it works and
[`docs/site.md`](docs/site.md) for what we know about the portal.

## Develop

```bash
pnpm install
npx openai-oauth --detach      # local ChatGPT-plan API on 127.0.0.1:10531
pnpm --filter extension dev    # then load apps/extension/.output/chrome-mv3
pnpm test                      # annotate package tests
```
