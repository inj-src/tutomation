/**
 * Plain RGBA pixels, row-major, 4 bytes per pixel. Canvas `ImageData` in the
 * extension and `@napi-rs/canvas` in Node both have this shape.
 */
export interface Pixels {
  width: number
  height: number
  data: Uint8ClampedArray
}

/** A box in pixels. `x2`/`y2` are exclusive. */
export interface Rect {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** A box in grid units: 0..100 on both axes of the upright page. */
export type GridBox = Rect

export type MarkKind = "underline" | "circle" | "tick" | "cross" | "correct" | "strike" | "comment" | "score" | "figure"

/** One mark as the solver gives it, in grid units. */
export interface Mark {
  kind: MarkKind
  /**
   * What the mark is about: the words for underline/circle/tick/cross, the whole part for
   * correct/score, the whole rejected answer for strike, the writing a comment refers to, the
   * drawing (or the place for it) a figure is about.
   */
  box: GridBox
  /** Required for `comment` (a specific remark, in the answer's language) and `score` (a number such as 0.5). */
  text?: string
  /** For `comment`: the next line of working, written on the blank paper below `box` from its left edge, where the student stopped. */
  next?: boolean
  /** For `figure`: the drawing to copy, as a box on the question and sample answer image, in its own 0–100 units. */
  from?: GridBox
}

/** The subset of the 2D canvas API the renderer uses, so browser and Node canvases both fit. */
export interface Ctx2D {
  canvas: { width: number; height: number }
  save(): void
  restore(): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, start: number, end: number): void
  stroke(): void
  fill(): void
  closePath(): void
  fillRect(x: number, y: number, w: number, h: number): void
  fillText(text: string, x: number, y: number): void
  strokeText(text: string, x: number, y: number): void
  measureText(text: string): { width: number }
  lineWidth: number
  lineCap: string
  lineJoin: string
  strokeStyle: unknown
  fillStyle: unknown
  globalAlpha: number
  font: string
  textAlign: string
  textBaseline: string
  /** For figures: a browser or Node canvas has it; the tests' mock does not. */
  drawImage?(image: unknown, x: number, y: number, w: number, h: number): void
}

export const toPx = (box: GridBox, width: number, height: number): Rect => ({
  x1: Math.round((Math.min(box.x1, box.x2) / 100) * width),
  y1: Math.round((Math.min(box.y1, box.y2) / 100) * height),
  x2: Math.round((Math.max(box.x1, box.x2) / 100) * width),
  y2: Math.round((Math.max(box.y1, box.y2) / 100) * height),
})
