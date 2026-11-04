import { refreshCredentials } from "libfx/chatgpt"
import type { FxProviderCredentials } from "libfx/browser"

/**
 * The teacher's ChatGPT login, used for every model call (driver and solver).
 * Kept in `chrome.storage.local`, so it never leaves this browser profile.
 */
const KEY = "chatgpt-credentials"
/** Refresh this long before expiry, so a long solver turn does not start on a dying token. */
const REFRESH_EARLY_MS = 5 * 60_000

export async function loadCredentials(): Promise<FxProviderCredentials | null> {
  const stored = await browser.storage.local.get(KEY)
  return (stored[KEY] as FxProviderCredentials | undefined) ?? null
}

export async function saveCredentials(credentials: FxProviderCredentials) {
  await browser.storage.local.set({ [KEY]: credentials })
}

export async function signOut() {
  await browser.storage.local.remove(KEY)
}

let refreshing: Promise<FxProviderCredentials> | null = null

/** Current credentials, refreshed first when they are about to expire. */
export async function freshCredentials(): Promise<FxProviderCredentials> {
  const current = await loadCredentials()
  if (!current) throw new Error("Not signed in to ChatGPT.")
  if (!current.expiresAt || current.expiresAt - Date.now() > REFRESH_EARLY_MS) return current
  // One refresh at a time: OpenAI rotates refresh tokens, so a second one would fail.
  refreshing ??= refreshCredentials(current)
    .then(async (next) => {
      await saveCredentials(next)
      return next
    })
    .finally(() => {
      refreshing = null
    })
  return refreshing
}
