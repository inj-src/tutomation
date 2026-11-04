// Diagnostic view of a prototype result: the annotated page with the grid, plus each mark's box as
// the solver gave it (thin blue outline), to tell model errors from rendering/snapping errors.
//   npx tsx scripts/overlay.ts <run-dir>/v3/<variant> <out-prefix>
import { writeFile } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createCanvas, loadImage } from "@napi-rs/canvas"

import { drawGrid, GRID_MARGIN } from "../src/grid"
import { inkMap } from "../src/ink"
import { drawMarks, placeMarks } from "../src/render"
import { toPx, type Ctx2D, type Mark } from "../src/types"

const [dir, prefix = "/tmp/tut-debug/overlay"] = process.argv.slice(2)
const result = JSON.parse(await readFile(join(dir!, "result.json"), "utf8")) as { variant: string; pages: { page: number; rotation: number; marks: Mark[] }[] }
const snap = result.variant.includes("snap-on")

for (const p of result.pages) {
  const img = await loadImage(join(dir!, "../..", `student-script-original-${p.page}.png`))
  const turned = p.rotation % 180 !== 0
  const w = turned ? img.height : img.width
  const h = turned ? img.width : img.height
  const page = createCanvas(w, h)
  const ctx = page.getContext("2d")
  ctx.translate(w / 2, h / 2)
  ctx.rotate((p.rotation * Math.PI) / 180)
  ctx.drawImage(img, -img.width / 2, -img.height / 2)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  const pixels = ctx.getImageData(0, 0, w, h)
  const ink = inkMap({ width: w, height: h, data: pixels.data })
  const pen = ctx as unknown as Ctx2D
  drawMarks(pen, placeMarks(pen, ink, p.marks, { snap }))

  const out = createCanvas(w + GRID_MARGIN * 2, h + GRID_MARGIN * 2)
  const o = out.getContext("2d")
  o.fillStyle = "white"
  o.fillRect(0, 0, out.width, out.height)
  o.drawImage(page, GRID_MARGIN, GRID_MARGIN)
  drawGrid(o as unknown as Ctx2D, { x1: GRID_MARGIN, y1: GRID_MARGIN, x2: GRID_MARGIN + w, y2: GRID_MARGIN + h }, { x1: 0, y1: 0, x2: 100, y2: 100 })
  // The solver's own boxes, labelled with their kind.
  o.strokeStyle = "rgb(30, 90, 255)"
  o.fillStyle = "rgb(30, 90, 255)"
  o.lineWidth = 1.5
  o.font = "bold 11px sans-serif"
  for (const m of p.marks) {
    const r = toPx(m.box, w, h)
    o.strokeRect(GRID_MARGIN + r.x1, GRID_MARGIN + r.y1, r.x2 - r.x1, r.y2 - r.y1)
    o.fillText(m.kind, GRID_MARGIN + r.x1 + 2, GRID_MARGIN + r.y1 - 3)
  }
  const file = `${prefix}-page-${p.page}.png`
  await writeFile(file, await out.encode("png"))
  console.log(file)
}
