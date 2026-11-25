// Draws a sheet of seeded ticks, large ticks and crosses, to eyeball the pen:
//   npx tsx scripts/pen-sheet.ts   → /tmp/tut-debug/pen-sheet.png
import { mkdir, writeFile } from "node:fs/promises"
import { createCanvas } from "@napi-rs/canvas"

import { crossStrokes, ink, seeded, tickStrokes } from "../src/pen"
import type { Ctx2D } from "../src/types"

const canvas = createCanvas(900, 420)
const ctx = canvas.getContext("2d") as unknown as Ctx2D & { fillStyle: string }
ctx.fillStyle = "#fbfaf6"
ctx.fillRect(0, 0, 900, 420)
ctx.fillStyle = "rgb(214, 28, 28)"
for (let i = 0; i < 12; i++) {
  const x = 30 + i * 72
  ink(ctx, tickStrokes(40, { left: x, cy: 60 }, seeded(1000 + i * 7919)), 2.8)
  ink(ctx, crossStrokes(30, x, 160, seeded(2000 + i * 7919)), 2.8)
}
for (let i = 0; i < 5; i++) ink(ctx, tickStrokes(130, { cx: 100 + i * 175, cy: 320 }, seeded(3000 + i * 7919)), 3.8)
await mkdir("/tmp/tut-debug", { recursive: true })
await writeFile("/tmp/tut-debug/pen-sheet.png", await canvas.encode("png"))
console.log("/tmp/tut-debug/pen-sheet.png")
