import { describe, expect, it } from "vitest"

import { inkMap } from "./ink"
import { bounds } from "./pen"
import { formatMark, placeMarks } from "./render"
import type { Ctx2D } from "./types"

const mockCtx = (width: number, height: number): Ctx2D =>
  ({
    canvas: { width, height },
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    ellipse() {},
    closePath() {},
    fill() {},
    stroke() {},
    fillRect() {},
    fillText() {},
    measureText: (t: string) => ({ width: t.length * 10 }),
    lineWidth: 2,
    lineCap: "round",
    lineJoin: "round",
    strokeStyle: "",
    fillStyle: "",
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "middle",
  }) as Ctx2D

describe("formatMark", () => {
  it("pads whole numbers to two digits", () => {
    expect(formatMark(0)).toBe("00")
    expect(formatMark(1)).toBe("01")
    expect(formatMark(10)).toBe("10")
  })
  it("leaves fractions as they are", () => {
    expect(formatMark(0.5)).toBe("0.5")
    expect(formatMark(1.5)).toBe("1.5")
    expect(formatMark(2.25)).toBe("2.25")
  })
})

describe("placeMarks bounds clamping", () => {
  it("clamps right-edge ticks and crosses inside the canvas", () => {
    const w = 740
    const h = 1000
    const ink = inkMap({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) })
    const placed = placeMarks(
      mockCtx(w, h),
      ink,
      [
        { kind: "tick", box: { x1: 3, y1: 34, x2: 99, y2: 86 } },
        { kind: "cross", box: { x1: 3, y1: 10, x2: 99, y2: 20 } },
        { kind: "circle", box: { x1: 30, y1: 50, x2: 96, y2: 55 } },
      ],
      { snap: false },
    )
    for (const p of placed) {
      const b = bounds(p.strokes!)
      expect(b.x1).toBeGreaterThanOrEqual(0)
      expect(b.x2).toBeLessThanOrEqual(w)
      expect(b.y1).toBeGreaterThanOrEqual(0)
      expect(b.y2).toBeLessThanOrEqual(h)
    }
  })
})
