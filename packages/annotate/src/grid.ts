import type { Ctx2D, GridBox, Rect } from "./types"

/** Space around the page for the edge labels, so labels never cover handwriting. */
export const GRID_MARGIN = 26

const CYAN = "rgb(0, 165, 200)"

/** A round step that gives about ten labelled lines across `span` units. */
export function majorStep(span: number) {
  const raw = span / 10
  const base = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map((m) => m * base).find((s) => s >= raw)
  return step ?? 10 * base
}

/**
 * Draws a cyan grid over `area` (pixels in `ctx`) labelled with the grid units
 * in `units`. The full page is units 0..100; a zoomed crop shows its own slice
 * of the same units, so the solver never converts between systems.
 *
 * `ctx` must leave `GRID_MARGIN` pixels free on every side of `area`.
 */
export function drawGrid(ctx: Ctx2D, area: Rect, units: GridBox) {
  const spanX = units.x2 - units.x1
  const spanY = units.y2 - units.y1
  const major = majorStep(Math.max(spanX, spanY))
  const minor = major / 2
  const px = (u: number) => area.x1 + ((u - units.x1) / spanX) * (area.x2 - area.x1)
  const py = (u: number) => area.y1 + ((u - units.y1) / spanY) * (area.y2 - area.y1)
  const ticks = (from: number, to: number, step: number) => {
    const out: number[] = []
    for (let u = Math.ceil(from / step - 1e-9) * step; u <= to + 1e-9; u += step) out.push(+u.toFixed(6))
    return out
  }
  const isMajor = (u: number) => Math.abs(u / major - Math.round(u / major)) < 1e-6

  ctx.save()
  ctx.strokeStyle = CYAN
  ctx.lineWidth = 1
  for (const u of ticks(units.x1, units.x2, minor)) {
    ctx.globalAlpha = isMajor(u) ? 0.4 : 0.18
    ctx.beginPath()
    ctx.moveTo(px(u) + 0.5, area.y1)
    ctx.lineTo(px(u) + 0.5, area.y2)
    ctx.stroke()
  }
  for (const u of ticks(units.y1, units.y2, minor)) {
    ctx.globalAlpha = isMajor(u) ? 0.4 : 0.18
    ctx.beginPath()
    ctx.moveTo(area.x1, py(u) + 0.5)
    ctx.lineTo(area.x2, py(u) + 0.5)
    ctx.stroke()
  }

  ctx.globalAlpha = 1
  ctx.fillStyle = CYAN
  ctx.font = "bold 11px sans-serif"
  ctx.textBaseline = "middle"
  const label = (u: number) => String(+u.toFixed(2))
  for (const u of ticks(units.x1, units.x2, major)) {
    ctx.textAlign = "center"
    ctx.fillText(label(u), px(u), area.y1 - GRID_MARGIN / 2)
    ctx.fillText(label(u), px(u), area.y2 + GRID_MARGIN / 2)
  }
  for (const u of ticks(units.y1, units.y2, major)) {
    ctx.textAlign = "right"
    ctx.fillText(label(u), area.x1 - 4, py(u))
    ctx.textAlign = "left"
    ctx.fillText(label(u), area.x2 + 4, py(u))
  }
  ctx.restore()
}
