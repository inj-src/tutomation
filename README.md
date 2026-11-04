# Tutomation

Agent-first browser extension that helps evaluate handwritten scripts on the
Udvash teacher portal. An fx terminal in the side panel drives the site; a
solver agent grades and annotates; the teacher approves every submit.

See [`docs/design.md`](docs/design.md) for how it works and
[`docs/site.md`](docs/site.md) for what we know about the portal.

## Develop

```bash
pnpm install
pnpm --filter extension build  # then load apps/extension/.output/chrome-mv3 unpacked
                               # open the side panel and sign in with ChatGPT once
pnpm test                      # annotate package tests
pnpm --filter @repo/annotate prototype   # annotation A/B on saved runs/ (uses ~/.fx login)
```
