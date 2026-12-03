import { describe, expect, it } from "vitest"

import { inkIn, inkMap, nextLineSpot, overlapArea } from "./ink"
import { bounds, OVALS, ovalStroke, SCORE_LINES, seeded, underlineStroke } from "./pen"
import { extensionOf, formatMark, placeMarks } from "./render"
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
    bezierCurveTo() {},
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

describe("tick", () => {
  it("over two lines, is drawn over the end of the last line, not at the box's right edge", () => {
    const w = 800
    const h = 400
    const data = new Uint8ClampedArray(w * h * 4).fill(255)
    // Two lines of "writing" (short upright strokes): a full-width line, then one ending at x 380.
    const write = (x1: number, x2: number, y1: number, y2: number) => {
      for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (x % 7 < 2) data.fill(30, (y * w + x) * 4, (y * w + x) * 4 + 3)
    }
    write(40, 760, 100, 130)
    write(40, 380, 160, 190)
    const ink = inkMap({ width: w, height: h, data })
    // As on 2026-12-01: the tick and an underline both given the box of the whole sentence.
    const box = { x1: 4, y1: 22, x2: 96, y2: 50 }
    const placed = placeMarks(mockCtx(w, h), ink, [{ kind: "underline", box }, { kind: "tick", box }], { snap: true })
    const tick = bounds(placed[1]!.strokes!)
    // Over the last letters of the line that ends at x 380, not out at the page's right edge.
    expect(tick.x1).toBeGreaterThan(300)
    expect(tick.x1).toBeLessThan(380)
    expect(tick.x2).toBeLessThan(460)
    expect((tick.y1 + tick.y2) / 2).toBeGreaterThan(140)
    expect((tick.y1 + tick.y2) / 2).toBeLessThan(200)
  })
})

describe("score underline", () => {
  it("varies from script to script, though the score sits in the same spot", () => {
    const shapes = new Set<number>()
    for (let i = 0; i < 12; i++) {
      // The same page but for a little writing that differs, as two scripts do.
      const data = new Uint8ClampedArray(400 * 300 * 4).fill(255)
      for (let y = 200; y < 210; y++) for (let x = 100; x < 120 + i * 9; x++) if (x % 5 < 2) data.fill(0, (y * 400 + x) * 4, (y * 400 + x) * 4 + 3)
      const [p] = placeMarks(mockCtx(400, 300), inkMap({ width: 400, height: 300, data }), [{ kind: "score", box: { x1: 10, y1: 10, x2: 60, y2: 40 }, text: "1" }], { snap: false })
      shapes.add(p!.strokes!.length * 1000 + Math.round(bounds(p!.strokes!).y2 - bounds(p!.strokes!).y1))
    }
    expect(shapes.size).toBeGreaterThan(1)
  })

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

  it("writes it in white space added below the page, under its writing, with no number", () => {
    const second = { ...comment, text: "$t_1 t_2 = \\frac{2u^2 \\sin 2\\alpha}{g^2}$", box: { x1: 50, y1: 60, x2: 90, y2: 70 } }
    const placed = placeMarks(mockCtx(600, 240), crowded(600, 240), [comment, second], { snap: false })
    expect(placed.map((p) => p.extended)).toEqual([1, 2])
    expect(placed.map((p) => p.lines![0])).toEqual([comment.text, second.text])
    for (const p of placed) {
      expect(p.textBox!.y1).toBeGreaterThanOrEqual(240)
      // Its middle is under its writing, as far as the page edges allow.
      const middle = (p.textBox!.x1 + p.textBox!.x2) / 2
      expect(middle).toBeGreaterThan(p.box.x1 - 100)
      expect(middle).toBeLessThan(p.box.x2 + 100)
    }
    // One under the other, never on top of each other.
    expect(overlapArea(placed[0]!.textBox!, [placed[1]!.textBox!])).toBe(0)
    expect(extensionOf(placed, 240)).toBeGreaterThan(0)
  })

  it("uses the page's own blank paper under the last writing before adding any below it", () => {
    // Four lines of writing down to a third of the page, a printed frame line near the foot, blank paper between.
    const w = 600
    const h = 800
    const data = new Uint8ClampedArray(w * h * 4).fill(255)
    const dark = (x1: number, y1: number, x2: number, y2: number) => {
      for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (x % 8 < 2) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)
    }
    for (const [y1, y2] of [[20, 50], [70, 110], [130, 170], [190, 300]] as const) dark(60, y1, 360, y2)
    for (let y = 770; y < 773; y++) for (let x = 10; x < 590; x++) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)
    const ink = inkMap({ width: w, height: h, data })
    const wide = { kind: "comment" as const, text: "$(x-5)^2+y^2=256+(x+5)^2+y^2-32\\sqrt{(x+5)^2+y^2}$", box: { x1: 10, y1: 8.75, x2: 60, y2: 13.75 } }
    const [p] = placeMarks(mockCtx(w, h), ink, [wide], { snap: false })
    expect(p!.extended).toBeUndefined()
    expect(p!.textBox!.y1).toBeGreaterThanOrEqual(300)
    expect(p!.textBox!.y2).toBeLessThanOrEqual(770)
    expect(inkIn(ink, p!.textBox!)).toBe(0)
    expect(extensionOf([p!], h)).toBe(0)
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

describe("next step", () => {
  const page = (w: number, h: number, inkRow?: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255)
    if (inkRow !== undefined) for (let y = inkRow; y < inkRow + 3; y++) data.fill(0, y * w * 4, (y + 1) * w * 4)
    return inkMap({ width: w, height: h, data })
  }
  const target = { x1: 100, y1: 10, x2: 400, y2: 60 }
  const size = { w: 400, h: 100 }
  const busy = [{ x1: 0, y1: 60, x2: 800, y2: 170 }]

  it("goes further down a short page when the paper just below is taken", () => {
    const { box } = nextLineSpot(page(800, 400), target, size, busy)
    expect(overlapArea(box, busy)).toBe(0)
    expect(box.y1).toBeGreaterThanOrEqual(170)
  })

  it("is not stopped by a ruled margin line running down the page", () => {
    const data = new Uint8ClampedArray(800 * 400 * 4).fill(255)
    for (let y = 0; y < 400; y++) data.fill(0, (y * 800 + 50) * 4, (y * 800 + 52) * 4)
    const { box } = nextLineSpot(inkMap({ width: 800, height: 400, data }), target, size, busy)
    expect(overlapArea(box, busy)).toBe(0)
  })

  it("never jumps past other writing to get there", () => {
    const ink = page(800, 400, 280)
    const { box } = nextLineSpot(ink, target, size, busy)
    expect(box.y1).toBeLessThan(280)
    expect(inkIn(ink, { x1: box.x1, y1: target.y2, x2: box.x2, y2: box.y1 })).toBe(0)
  })
})
