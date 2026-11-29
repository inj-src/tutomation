import { createStore, del, delMany, get, promisifyRequest, set, update } from "idb-keyval"

import { DRIVER_MODEL } from "./codex-bridge"

/**
 * Everything the fx terminal keeps between side-panel openings, in the
 * extension's IndexedDB: conversations, settings, the ChatGPT login and prompt
 * history. Adapted from the hospital_v2 print-template editor.
 */
const database = createStore("tutomation-terminal", "records")
const MAX_HISTORY_ENTRIES = 500
const MAX_PROMPT_BYTES = 64 * 1024

type Revisioned = { bytes: Uint8Array; revision: string }
type SessionSummary = { id: string; updatedAtMs: number }
type HistoryEntry = { value: string; timestampMs: number }

const conflict = (message: string, code: string) => Object.assign(new Error(message), { code })

/** Writes `bytes` under `key` only if the stored revision is still `expected`. */
function commitRevisioned(key: string, bytes: Uint8Array, expected: string | undefined, code: string, extra?: (store: IDBObjectStore) => void) {
  return database("readwrite", async (store) => {
    const committed = promisifyRequest(store.transaction)
    const current = await promisifyRequest<Revisioned | undefined>(store.get(key))
    if (current?.revision !== expected) throw conflict("Changed in another side panel.", code)
    const revision = crypto.randomUUID()
    store.put({ bytes, revision } satisfies Revisioned, key)
    extra?.(store)
    await committed
    return { revision }
  })
}

/** The driver's model as fx names it. */
const PINNED_MODEL = `openai/${DRIVER_MODEL.id}`

/**
 * fx records the model in each session (its preferences and every turn) and
 * resumes on it, ahead of FX_MODEL. Every driver request runs on the pinned
 * model anyway (see codex-bridge.ts), so a session saved under any other model,
 * of any provider, is loaded as the current one; otherwise fx keeps showing,
 * and asking for, the old name.
 */
export function withDriverModel(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes)
  const pinned = text.replace(/"model":"[\w.-]+\/[^"]+"/g, `"model":"${PINNED_MODEL}"`)
  return pinned === text ? bytes : new TextEncoder().encode(pinned)
}

/**
 * fx's own settings. Its `model` setting (saved by a past `/model` pick) beats
 * FX_MODEL and the session, so it always reads as the pinned model.
 */
export async function readConfig(id: string, stored: () => Promise<string | null>) {
  return id === "model" ? PINNED_MODEL : stored()
}

export const terminalStorage = {
  configStore: {
    get(id: string) {
      return readConfig(id, async () => (await get<string>(`config:${id}`, database)) ?? null)
    },
    set(id: string, value: string) {
      return set(`config:${id}`, value, database)
    },
  },

  promptHistoryStore: {
    async load(workspaceRoot: string, limit: number) {
      const entries = await get<HistoryEntry[]>(`history:${workspaceRoot}`, database)
      return limit > 0 ? (entries ?? []).slice(-limit).map(({ value }) => value) : []
    },
    async append(workspaceRoot: string, value: string, timestampMs: number) {
      if (new TextEncoder().encode(value).byteLength > MAX_PROMPT_BYTES) return "record_too_large" as const
      let duplicate = false
      await update<HistoryEntry[]>(
        `history:${workspaceRoot}`,
        (entries = []) => {
          if (entries.at(-1)?.value === value) {
            duplicate = true
            return entries
          }
          return [...entries, { value, timestampMs }].slice(-MAX_HISTORY_ENTRIES)
        },
        database,
      )
      return duplicate ? ("duplicate" as const) : undefined
    },
    clear(workspaceRoot: string) {
      return del(`history:${workspaceRoot}`, database)
    },
  },

  sessionStore: {
    async load(id: string) {
      const saved = (await get<Revisioned>(`session:${id}`, database)) ?? null
      return saved && { ...saved, bytes: withDriverModel(saved.bytes) }
    },
    commit(id: string, bytes: Uint8Array, expectedRevision: string | undefined) {
      return commitRevisioned(`session:${id}`, bytes, expectedRevision, "FX_SESSION_REVISION_CONFLICT", (store) =>
        store.put({ id, updatedAtMs: Date.now() } satisfies SessionSummary, `session-summary:${id}`),
      )
    },
    list() {
      // Summaries alone, without loading every conversation's bytes.
      return database("readonly", (store) =>
        promisifyRequest<SessionSummary[]>(store.getAll(IDBKeyRange.bound("session-summary:", "session-summary:￿"))),
      )
    },
    remove(id: string) {
      return delMany([`session:${id}`, `session-summary:${id}`], database)
    },
  },

  /** The ChatGPT device login (`/login codex`), kept so it survives reopening the panel. */
  oauthSessionStore: {
    async load() {
      return (await get<Revisioned>("oauth", database)) ?? null
    },
    commit(bytes: Uint8Array, expectedRevision: string | undefined) {
      return commitRevisioned("oauth", bytes, expectedRevision, "FX_OAUTH_SESSION_REVISION_CONFLICT")
    },
    remove(expectedRevision: string | undefined) {
      return database("readwrite", async (store) => {
        const committed = promisifyRequest(store.transaction)
        const current = await promisifyRequest<Revisioned | undefined>(store.get("oauth"))
        if (!current) return "missing" as const
        if (current.revision !== expectedRevision) return false
        store.delete("oauth")
        await committed
        return true
      })
    },
  },
}
