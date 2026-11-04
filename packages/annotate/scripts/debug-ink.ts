// Writes /tmp/tut-debug/<pageN>-ink.png (black = ink) and -grid.png for each page given, to tune ink detection.
//   npx tsx scripts/debug-ink.ts <page.png>...
import { createCanvas, loadImage } from "@napi-rs/canvas"
import { mkdir, writeFile } from "node:fs/promises"
import { inkMap } from "../src/ink"
import { drawGrid, GRID_MARGIN } from "../src/grid"

await mkdir("/tmp/tut-debug", { recursive: true })
for (const [name, file] of process.argv.slice(2).map((f, i) => [`page${i + 1}`, f] as const)) {
  const img = await loadImage(file)
  const c = createCanvas(img.width, img.height); const ctx = c.getContext("2d"); ctx.drawImage(img, 0, 0)
  const d = ctx.getImageData(0, 0, img.width, img.height)
  const t = Date.now(); const ink = inkMap({ width: d.width, height: d.height, data: d.data }); const ms = Date.now() - t
  const out = ctx.createImageData(d.width, d.height)
  for (let i = 0; i < ink.mask.length; i++) { const v = ink.mask[i] ? 0 : 255; out.data[i*4]=v; out.data[i*4+1]=v; out.data[i*4+2]=v; out.data[i*4+3]=255 }
  const m = createCanvas(d.width, d.height); m.getContext("2d").putImageData(out, 0, 0)
  await writeFile(`/tmp/tut-debug/${name}-ink.png`, await m.encode("png"))
  const g = createCanvas(img.width + GRID_MARGIN*2, img.height + GRID_MARGIN*2); const gc = g.getContext("2d")
  gc.fillStyle = "white"; gc.fillRect(0,0,g.width,g.height); gc.drawImage(img, GRID_MARGIN, GRID_MARGIN)
  drawGrid(gc as any, { x1: GRID_MARGIN, y1: GRID_MARGIN, x2: GRID_MARGIN + img.width, y2: GRID_MARGIN + img.height }, { x1: 0, y1: 0, x2: 100, y2: 100 })
  await writeFile(`/tmp/tut-debug/${name}-grid.png`, await g.encode("png"))
  console.log(name, `${ms}ms`)
}
