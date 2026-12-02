/**
 * Moves images stored as base64 in the database (before migration 0003) to
 * files on disk (src/images.ts), checking each file against its hash before
 * emptying its row. It connects without migrating: 0003 refuses to run until
 * this has moved every image. Safe to run again.
 *
 *   pnpm --filter @repo/dataset move-images
 */
import { createHash } from "node:crypto"
import pg from "pg"

import { DEFAULT_IMAGES_DIR, readImage, writeImage } from "../src/images"
import { DEFAULT_DATABASE_URL } from "../src/url"

const dir = process.env.DATASET_IMAGES_DIR ?? DEFAULT_IMAGES_DIR
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL, max: 2 })
const counts = { moved: 0, mismatched: 0 }
const hasData = await pool.query("select 1 from information_schema.columns where table_name = 'images' and column_name = 'data'")
const skip: string[] = []
while (hasData.rowCount) {
  const { rows } = await pool.query<{ sha256: string; mime: string; data: string }>("select sha256, mime, data from images where data is not null and not (sha256 = any($1)) limit 100", [skip])
  if (!rows.length) break
  for (const row of rows) {
    const bytes = Buffer.from(row.data, "base64")
    if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
      // Only a damaged row: it stays in the database, and 0003 will not run until someone looks at it.
      counts.mismatched++
      skip.push(row.sha256)
      console.warn(`${row.sha256}: its data does not match its hash; left in the database`)
      continue
    }
    const path = await writeImage(dir, row.sha256, row.mime, bytes)
    if (!(await readImage(dir, path)).equals(bytes)) throw new Error(`${path} on disk differs from the database's copy; stopping.`)
    await pool.query("update images set path = $1, data = null where sha256 = $2", [path, row.sha256])
    counts.moved++
  }
  if (counts.moved % 1000 < 100) console.log(JSON.stringify(counts))
}
console.log(JSON.stringify({ ...counts, dir }))
await pool.end()
