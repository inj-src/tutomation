import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import pg from "pg"

import { DEFAULT_IMAGES_DIR } from "./images"
import * as schema from "./schema"
import { DEFAULT_DATABASE_URL } from "./url"

export type Dataset = Awaited<ReturnType<typeof openDataset>>

/** Connects to the dataset database and brings its tables up to date. Images are kept as files in `imagesDir`. */
export async function openDataset(url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL, imagesDir = process.env.DATASET_IMAGES_DIR ?? DEFAULT_IMAGES_DIR) {
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  const db = drizzle({ client: pool, schema })
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) })
  return { db, pool, imagesDir, close: () => pool.end() }
}

/** The repo's commit and whether the tree has changes, to tell attempts' code apart. */
export function gitState(cwd: string) {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim()
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, encoding: "utf8" }).trim() !== ""
    return { commit, dirty }
  } catch {
    return { commit: null, dirty: null }
  }
}
