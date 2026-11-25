// The local CLI proxy's client key, for prototype runs through it: $CLIPROXY_API_KEY, or the
// first access key in the proxy's own config (~/cliproxyapi/config.yaml).
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export async function cliproxyKey(): Promise<string> {
  if (process.env.CLIPROXY_API_KEY) return process.env.CLIPROXY_API_KEY
  const config = await readFile(join(homedir(), "cliproxyapi/config.yaml"), "utf8")
  const key = config.match(/^\s*api-keys:\s*\n\s*-\s*"?([^"\s]+)/m)?.[1]
  if (!key) throw new Error("No CLI proxy key: set CLIPROXY_API_KEY.")
  return key
}
