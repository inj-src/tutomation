import { readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { FxProviderCredentials } from "libfx/node"

/**
 * The ChatGPT login the fx CLI already holds. Refreshed tokens are written back in fx's own
 * format, because OpenAI rotates refresh tokens and a stale copy would log the CLI out.
 */
const FILE = join(homedir(), ".fx", "chatgpt-auth.json")

interface FxAuthFile {
  version: number
  access_token: string
  refresh_token: string
  expires_at_ms: number
  account_id: string
}

export async function loadCodexCredentials(): Promise<FxProviderCredentials> {
  const file = JSON.parse(await readFile(FILE, "utf8")) as FxAuthFile
  return {
    accessToken: file.access_token,
    refreshToken: file.refresh_token,
    accountId: file.account_id,
    expiresAt: file.expires_at_ms,
  }
}

export async function saveCodexCredentials(credentials: FxProviderCredentials) {
  const file = JSON.parse(await readFile(FILE, "utf8")) as FxAuthFile
  await writeFile(
    FILE,
    JSON.stringify({
      ...file,
      access_token: credentials.accessToken,
      refresh_token: credentials.refreshToken ?? file.refresh_token,
      account_id: credentials.accountId ?? file.account_id,
      expires_at_ms: credentials.expiresAt ?? file.expires_at_ms,
    }),
    { mode: 0o600 },
  )
}
