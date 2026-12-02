import { existsSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * Images live on disk, outside the repo, named by the SHA-256 of their bytes:
 * `<dir>/ab/ab12….jpg`. The database keeps each one's hash, type, size and path.
 * Being outside the repo, no image of a student's script can be committed.
 */
export const DEFAULT_IMAGES_DIR = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "tutomation", "images")

const EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }

/** An image's path under the images folder. */
export const imagePath = (sha256: string, mime: string) => `${sha256.slice(0, 2)}/${sha256}.${EXTENSION[mime] ?? "bin"}`

/** Writes an image once (a file already there is the same bytes); resolves to its path under `dir`. */
export async function writeImage(dir: string, sha256: string, mime: string, bytes: Uint8Array) {
  const path = imagePath(sha256, mime)
  const full = join(dir, path)
  if (existsSync(full)) return path
  await mkdir(dirname(full), { recursive: true })
  // Written aside and renamed, so a reader never sees half an image.
  const partial = `${full}.${process.pid}.${Math.random().toString(36).slice(2)}.partial`
  await writeFile(partial, bytes)
  await rename(partial, full)
  return path
}

/** An image's bytes, by the path the database gives. */
export const readImage = (dir: string, path: string) => readFile(join(dir, path))
