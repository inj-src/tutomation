// Re-renders a saved prototype result without calling the model, to try renderer or snap changes:
//   npx tsx scripts/rerender.ts <run-dir>/v3/<variant> [--snap on|off]
// Writes /tmp/tut-debug/rerender-<snap|nosnap>-<page>.png
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createCanvas, loadImage } from "@napi-rs/canvas"

import { inkMap } from "../src/ink"
import { drawMarks, placeMarks } from "../src/render"
import type { Ctx2D, Mark } from "../src/types"

const dir = process.argv[2]!
const flag = process.argv.indexOf("--snap")
const snap = flag > 0 && process.argv[flag + 1] === "on"
const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as {
  pages: { page: number; rotation: number; marks: Mark[] }[]
}
await mkdir("/tmp/tut-debug", { recursive: true })
for (const p of result.pages) {
  const img = await loadImage(join(dir, "../..", `student-script-original-${p.page}.png`))
  const turned = p.rotation % 180 !== 0
  const canvas = createCanvas(turned ? img.height : img.width, turned ? img.width : img.height)
  const ctx = canvas.getContext("2d")
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.rotate((p.rotation * Math.PI) / 180)
  ctx.drawImage(img, -img.width / 2, -img.height / 2)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const ink = inkMap({ width: pixels.width, height: pixels.height, data: pixels.data })
  const pen = ctx as unknown as Ctx2D
  drawMarks(pen, placeMarks(pen, ink, p.marks, { snap }))
  const out = join("/tmp/tut-debug", `rerender-${snap ? "snap" : "nosnap"}-${p.page}.png`)
  await writeFile(out, await canvas.encode("png"))
  console.log(out)
}
