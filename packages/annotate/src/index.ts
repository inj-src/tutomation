/**
 * Page geometry shared by the solver tools. Everything works on plain RGBA
 * pixel buffers so the same code runs in the extension (canvas ImageData)
 * and in Node for the prototype (@napi-rs/canvas).
 */
export interface Pixels {
  width: number
  height: number
  /** RGBA, row-major, 4 bytes per pixel. */
  data: Uint8ClampedArray
}

/** A box in grid units: 0..100 on both axes of the upright page. */
export interface GridBox {
  x1: number
  y1: number
  x2: number
  y2: number
}
