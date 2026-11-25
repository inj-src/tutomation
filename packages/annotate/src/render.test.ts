import { describe, expect, it } from "vitest"

import { inkMap, overlapArea } from "./ink"
import { bounds, OVALS, ovalStroke, SCORE_LINES, seeded, underlineStroke } from "./pen"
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
    strokeText() {},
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

describe("ticks and crosses", () => {
  it("step off an oval they would be drawn through", () => {
    const w = 800
    const h = 600
    const ink = inkMap({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) })
    // A tick at the end of one word, right where the next word is circled.
    const placed = placeMarks(
      mockCtx(w, h),
      ink,
      [
        { kind: "circle", box: { x1: 41, y1: 40, x2: 49, y2: 44 } },
        { kind: "tick", box: { x1: 30, y1: 40, x2: 40, y2: 44 } },
      ],
      { snap: false },
    )
    const oval = bounds(placed[0]!.strokes!)
    const tick = bounds(placed[1]!.strokes!)
    const area = (tick.x2 - tick.x1) * (tick.y2 - tick.y1)
    expect(overlapArea(tick, [oval]) / area).toBeLessThan(0.2)
  })
})

describe("scale", () => {
  it("writes smaller on a small page than on a full-width one", () => {
    const heightOf = (w: number, h: number) => {
      const ink = inkMap({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) })
      const [p] = placeMarks(mockCtx(w, h), ink, [{ kind: "score", text: "1", box: { x1: 20, y1: 20, x2: 80, y2: 60 } }], { snap: false })
      return p!.textBox!.y2 - p!.textBox!.y1
    }
    expect(heightOf(457, 131)).toBeLessThan(heightOf(800, 600) * 0.6)
  })
})

describe("strike", () => {
  it("runs one stroke corner to corner across the answer", () => {
    const w = 800
    const h = 600
    const ink = inkMap({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) })
    const [p] = placeMarks(mockCtx(w, h), ink, [{ kind: "strike", box: { x1: 10, y1: 10, x2: 90, y2: 90 } }], { snap: true })
    expect(p!.strokes).toHaveLength(1)
    const b = bounds(p!.strokes!)
    expect(b.x2 - b.x1).toBeGreaterThan(w * 0.6)
    expect(b.y2 - b.y1).toBeGreaterThan(h * 0.6)
  })
})

describe("score underline", () => {
  it("sits under the number, about as wide as it, and rises to the right", () => {
    const w = 800
    const h = 600
    const ink = inkMap({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) })
    for (const scoreLine of SCORE_LINES) {
      const [p] = placeMarks(mockCtx(w, h), ink, [{ kind: "score", text: "1.5", box: { x1: 20, y1: 20, x2: 80, y2: 60 } }], { snap: false, scoreLine })
      const text = p!.textBox!
      const b = bounds(p!.strokes!)
      const main = p!.strokes![0]!
      // Starts below the digits' middle, stays inside the score's box, spans the number, and rises.
      expect(main[0]![1]).toBeGreaterThan(text.y1 + (text.y2 - text.y1) * 0.6)
      expect(b.y2).toBeLessThanOrEqual(text.y2 + 2)
      expect(b.x2 - b.x1).toBeGreaterThan(30 * 0.8)
      expect(main.at(-1)![1]).toBeLessThan(main[0]![1])
    }
  })
})

describe("comment on a crowded page", () => {
  // Writing edge to edge: a dark line every 8 px.
  const crowded = (w: number, h: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255)
    for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x++) data.fill(0, ((y * w + x) * 4), (y * w + x) * 4 + 3)
    return inkMap({ width: w, height: h, data })
  }
  const comment = { kind: "comment" as const, text: "Show the radical chain steps here", box: { x1: 20, y1: 40, x2: 60, y2: 50 } }

  it("shrinks and outlines the text in the paper's colour", () => {
    const [p] = placeMarks(mockCtx(600, 240), crowded(600, 240), [comment], { snap: false })
    expect(p!.textScale).toBeLessThan(1)
    expect(p!.outline).toBe("rgb(255, 255, 255)")
  })

  it("leaves text on blank paper as it is", () => {
    const blank = inkMap({ width: 600, height: 240, data: new Uint8ClampedArray(600 * 240 * 4).fill(255) })
    const [p] = placeMarks(mockCtx(600, 240), blank, [comment], { snap: false })
    expect(p!.textScale).toBe(1)
    expect(p!.outline).toBeUndefined()
  })
})

describe("ovals", () => {
  it("every style keeps the word inside the ring", () => {
    for (const style of OVALS) {
      for (let seed = 1; seed <= 20; seed++) {
        const [points] = ovalStroke(200, 100, 60, 20, seeded(seed), style)
        // Tilt is a few degrees, so the normalised radius stays close to at least 1.
        for (const [x, y] of points!) expect(Math.hypot((x - 200) / 60, (y - 100) / 20)).toBeGreaterThan(0.93)
      }
    }
  })
})

describe("long underline", () => {
  it("never bends further than it is allowed to", () => {
    for (let seed = 1; seed < 40; seed++) {
      const [stroke] = underlineStroke(
        [
          [0, 100],
          [600, 100],
        ],
        seeded(seed),
        3,
      )
      // The smooth curve through the key points can round a turn a touch wider than the points.
      for (const [, y] of stroke!) expect(Math.abs(y - 100)).toBeLessThanOrEqual(3.3)
    }
  })
})
