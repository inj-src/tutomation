// Why did a mark snap or not? Prints the solver's box, the ink found and acceptSnap's checks.
//   npx tsx scripts/debug-snap.ts <run-dir>/v3/<variant> <page> <mark-index>
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createCanvas, loadImage } from "@napi-rs/canvas"
import { inkMap, snapToInk } from "../src/ink"
import { toPx, type Mark } from "../src/types"

const [dir, pageArg = "1", indexArg = "0"] = process.argv.slice(2)
const result = JSON.parse(await readFile(join(dir!, "result.json"), "utf8")) as { pages: { page: number; rotation: number; marks: Mark[] }[] }
const p = result.pages.find((x) => x.page === Number(pageArg))!
const img = await loadImage(join(dir!, "../..", `student-script-original-${p.page}.png`))
const turned = p.rotation % 180 !== 0
const w = turned ? img.height : img.width
const h = turned ? img.width : img.height
const c = createCanvas(w, h)
const ctx = c.getContext("2d")
ctx.translate(w / 2, h / 2)
ctx.rotate((p.rotation * Math.PI) / 180)
ctx.drawImage(img, -img.width / 2, -img.height / 2)
ctx.setTransform(1, 0, 0, 1, 0, 0)
const ink = inkMap({ width: w, height: h, data: ctx.getImageData(0, 0, w, h).data } as never)
const mark = p.marks[Number(indexArg)]!
const target = toPx(mark.box, w, h)
const margin = Math.round(0.05 * Math.min(w, h))
const snap = snapToInk(ink, target, margin)
console.log({ kind: mark.kind, target, margin, snapped: snap.snapped, box: snap.box })
