import { describe, expect, it } from "vitest"

import { answerBounds, baselines, blankSpot, type Path, inkMap, inkIn, isSingleColour, nextLineSpot, offIn, scoreSpot, overlapArea, snapToInk } from "./ink"

const blankPage = (width: number, height: number) => inkMap({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) })

/** A white page with black rectangles drawn on it. */
const page = (width: number, height: number, blacks: { x1: number; y1: number; x2: number; y2: number }[]) => {
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  for (const r of blacks)
    for (let y = r.y1; y < r.y2; y++)
      for (let x = r.x1; x < r.x2; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3)
  return inkMap({ width, height, data })
}

describe("text placement", () => {
  const ink = blankPage(400, 400)
  const target = { x1: 100, y1: 100, x2: 200, y2: 120 }
  const size = { w: 80, h: 24 }

  it("puts a comment right next to its target on blank paper", () => {
    const { box } = blankSpot(ink, target, size)
    expect(Math.abs((box.y1 + box.y2) / 2 - 110)).toBeLessThan(30)
  })

  it("writes the next line of working below the last line, from its left edge, even with a clean gap above", () => {
    // Three lines of working with a wide gap between the first two, as on a real script.
    const lines = page(400, 400, [
      { x1: 40, y1: 40, x2: 360, y2: 60 },
      { x1: 40, y1: 120, x2: 360, y2: 140 },
      { x1: 40, y1: 160, x2: 360, y2: 180 },
    ])
    const last = { x1: 40, y1: 160, x2: 360, y2: 180 }
    const { box } = nextLineSpot(lines, last, size)
    expect(box.y1).toBeGreaterThanOrEqual(180)
    expect(box.y1).toBeLessThan(220)
    expect(Math.abs(box.x1 - 40)).toBeLessThan(40)
    expect(inkIn(lines, box)).toBe(0)
  })

  it("never covers a red mark already placed there", () => {
    const first = blankSpot(ink, target, size).box
    const second = blankSpot(ink, target, size, [first]).box
    expect(overlapArea(second, [first])).toBe(0)
  })

  it("moves a score off another score", () => {
    const part = { x1: 120, y1: 100, x2: 300, y2: 200 }
    const first = scoreSpot(ink, part, size)
    const second = scoreSpot(ink, part, size, [first])
    expect(overlapArea(second, [first])).toBe(0)
  })

  it("puts a score beside the first line when that paper is clear, however close the lines above and below", () => {
    // The question number just above, the first line indented, the next line starting at the left edge; blank paper under it all.
    const ink = page(800, 400, [
      { x1: 20, y1: 12, x2: 60, y2: 30 },
      { x1: 80, y1: 40, x2: 500, y2: 80 },
      { x1: 30, y1: 100, x2: 480, y2: 125 },
      { x1: 30, y1: 140, x2: 300, y2: 180 },
    ])
    const box = scoreSpot(ink, { x1: 64, y1: 39, x2: 512, y2: 197 }, { w: 43, h: 57 }, [], 6, [], 15)
    expect(box.y1).toBeLessThan(80)
    expect(inkIn(ink, box)).toBe(0)
    // The same when the part starts at the question number, as the automatic score's part does.
    const fromNumber = scoreSpot(ink, { x1: 20, y1: 12, x2: 500, y2: 180 }, { w: 43, h: 57 }, [], 6, [], 15)
    expect(fromNumber.y1).toBeLessThan(80)
    expect(inkIn(ink, fromNumber)).toBe(0)
  })

  it("puts a score beside or under its part rather than in a tight gap above it", () => {
    // Part (b) starts at the left edge, right under the previous part's writing;
    // its lower lines are indented and there is blank paper under it.
    const ink = page(400, 400, [
      { x1: 60, y1: 120, x2: 300, y2: 136 },
      { x1: 10, y1: 150, x2: 380, y2: 170 },
      { x1: 60, y1: 185, x2: 380, y2: 200 },
      { x1: 60, y1: 215, x2: 380, y2: 230 },
      { x1: 60, y1: 235, x2: 380, y2: 250 },
    ])
    const box = scoreSpot(ink, { x1: 8, y1: 148, x2: 385, y2: 252 }, { w: 30, h: 24 })
    expect(box.y1).toBeGreaterThan(148)
    expect(inkIn(ink, box)).toBe(0)
  })
})

describe("snapping", () => {

  it("ignores a long border line running through the box", () => {
    // A small word ("1") and the answer box's vertical border right beside it.
    const ink = page(400, 400, [
      { x1: 200, y1: 190, x2: 210, y2: 212 },
      { x1: 214, y1: 0, x2: 217, y2: 400 },
    ])
    const { box, snapped } = snapToInk(ink, { x1: 196, y1: 186, x2: 216, y2: 216 }, 20)
    expect(snapped).toBe(true)
    expect(box.y2 - box.y1).toBeLessThan(30)
    expect(box.x2).toBeLessThan(212)
  })
})

it("keeps the printed margin outside the SAQ answer's score box", () => {
  const ink = page(400, 400, [
    { x1: 30, y1: 40, x2: 200, y2: 47 },
    { x1: 24, y1: 70, x2: 250, y2: 78 },
    { x1: 390, y1: 0, x2: 392, y2: 400 },
    { x1: 394, y1: 210, x2: 398, y2: 350 },
  ])
  expect(answerBounds(ink, true)).toEqual({ x1: 24, y1: 40, x2: 250, y2: 78 })
  expect(answerBounds(ink)?.y2).toBe(350)
})

describe("score beside the right part", () => {
  it("does not put a part's score level with the next part", () => {
    // Part (a) starts at the left edge, so there is no room beside it; part (b) is right under it.
    const ink = page(400, 200, [
      { x1: 6, y1: 40, x2: 380, y2: 60 },
      { x1: 6, y1: 75, x2: 30, y2: 95 },
    ])
    const a = { x1: 4, y1: 38, x2: 385, y2: 62 }
    const b = { x1: 4, y1: 73, x2: 40, y2: 97 }
    const box = scoreSpot(ink, a, { w: 30, h: 20 }, [], 6, [b])
    const cy = (box.y1 + box.y2) / 2
    expect(cy < b.y1 || cy > b.y2).toBe(true)
  })
})

describe("single-colour pages", () => {
  const filled = (rgb: [number, number, number], w = 200, h = 300) => {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i++) data.set([...rgb, 255], i * 4)
    return { width: w, height: h, data }
  }
  it("spots a flat green or black upload", () => {
    expect(isSingleColour(filled([20, 160, 60]))).toBe(true)
    expect(isSingleColour(filled([0, 0, 0]))).toBe(true)
  })
  it("leaves blank white paper and pages with writing alone", () => {
    expect(isSingleColour(filled([250, 250, 248]))).toBe(false)
    // Grey paper photo with sparse writing: 98% of it paper (the case that was misread as flat).
    const written = filled([168, 170, 176])
    for (let i = 0; i < written.data.length / 4; i += 50) written.data.set([40, 40, 60], i * 4)
    expect(isSingleColour(written)).toBe(false)
  })
})

describe("background around the photo", () => {
  // The left third is a dark desk; the paper starts at x = 150.
  const ink = page(400, 400, [{ x1: 0, y1: 0, x2: 150, y2: 400 }])

  it("is not paper, but is not writing either", () => {
    expect(offIn(ink, { x1: 20, y1: 20, x2: 120, y2: 380 })).toBeGreaterThan(100 * 300)
  })

  it("keeps a comment off it", () => {
    const { box } = blankSpot(ink, { x1: 160, y1: 100, x2: 250, y2: 120 }, { w: 80, h: 24 })
    expect(offIn(ink, box)).toBe(0)
  })

  it("keeps a score off it, and inside the page edge", () => {
    const box = scoreSpot(ink, { x1: 155, y1: 100, x2: 380, y2: 200 }, { w: 40, h: 24 }, [], 6, [], 12)
    expect(offIn(ink, box)).toBe(0)
    const plain = scoreSpot(blankPage(400, 400), { x1: 2, y1: 100, x2: 380, y2: 200 }, { w: 40, h: 24 }, [], 6, [], 12)
    expect(plain.x1).toBeGreaterThanOrEqual(12)
  })
})

describe("underlines follow the writing", () => {
  const ends = (path: Path) => [path[0]!, path.at(-1)!] as const
  /** Pixels of writing a path's centre line passes over. */
  const crossed = (ink: ReturnType<typeof page>, path: Path) => {
    let n = 0
    for (let x = Math.ceil(path[0]![0]); x < path.at(-1)![0]; x++) {
      const i = Math.max(1, path.findIndex(([px]) => px >= x))
      const [ax, ay] = path[i - 1]!
      const [bx, by] = path[i]!
      const y = Math.round(bx === ax ? ay : ay + ((by - ay) * (x - ax)) / (bx - ax))
      n += ink.mask[y * ink.width + x]!
    }
    return n
  }
  /** A row of 10x20 "letters" starting at (x, y), each one `drop` px lower than the last. */
  const word = (x: number, y: number, count: number, drop = 0) =>
    Array.from({ length: count }, (_, i) => ({ x1: x + i * 14, y1: Math.round(y + i * drop), x2: x + i * 14 + 10, y2: Math.round(y + i * drop) + 20 }))

  it("tilts with a line that runs downhill", () => {
    const ink = page(400, 200, word(20, 40, 20, 1.5))
    const paths = baselines(ink, { x1: 10, y1: 30, x2: 310, y2: 100 })
    expect(paths).toHaveLength(1)
    const [start, end] = ends(paths[0]!)
    expect(end[1] - start[1]).toBeGreaterThan(15)
    // Under the letters, not through them.
    expect(start[1]).toBeGreaterThanOrEqual(56)
  })

  it("draws one line under each line of writing in a tall box", () => {
    const ink = page(400, 200, [...word(20, 30, 15), ...word(20, 80, 15)])
    const paths = baselines(ink, { x1: 10, y1: 20, x2: 240, y2: 110 })
    expect(paths).toHaveLength(2)
    expect(ends(paths[0]!)[0][1]).toBeLessThan(60)
    expect(ends(paths[1]!)[0][1]).toBeGreaterThan(95)
  })

  it("breaks across a wide gap between words", () => {
    const ink = page(400, 200, [...word(20, 40, 5), ...word(250, 40, 5)])
    const paths = baselines(ink, { x1: 10, y1: 30, x2: 330, y2: 70 })
    expect(paths).toHaveLength(2)
    expect(ends(paths[0]!)[1][0]).toBeLessThan(120)
    expect(ends(paths[1]!)[0][0]).toBeGreaterThan(200)
  })

  it("does not underline a drawn arrow under the writing", () => {
    // Thin pen strokes for the letters; the arrow's long shaft is the heaviest row on the page and
    // its head makes the band as tall as a third of a letter, so only the shape gives it away.
    const strokes = Array.from({ length: 12 }, (_, i) => ({ x1: 20 + i * 14, y1: 30, x2: 24 + i * 14, y2: 50 }))
    const shaft = { x1: 20, y1: 66, x2: 140, y2: 68 }
    const head = { x1: 120, y1: 63, x2: 160, y2: 71 }
    const ink = page(400, 200, [...strokes, shaft, head])
    const paths = baselines(ink, { x1: 10, y1: 20, x2: 190, y2: 80 })
    expect(paths).toHaveLength(1)
    expect(ends(paths[0]!)[0][1]).toBeLessThan(60)
  })

  it("bends up into the gap where the next line rises close, without crossing it", () => {
    // Line two starts 16 px below line one, but its right half is written 11 px higher, 5 px under it.
    const lower = [...word(20, 66, 8), ...word(132, 55, 8)]
    const ink = page(400, 200, [...word(20, 30, 16), ...lower])
    const paths = baselines(ink, { x1: 10, y1: 25, x2: 250, y2: 55 }, { x1: 10, y1: 25, x2: 250, y2: 55 }, 4)
    expect(paths).toHaveLength(1)
    expect(crossed(ink, paths[0]!)).toBe(0)
    const [start, end] = ends(paths[0]!)
    expect(start[1]).toBeCloseTo(54, 0)
    expect(end[1]).toBeLessThan(start[1])
  })

  it("lifts the pen where the next line touches this one", () => {
    // A tall stroke of line two reaches to 2 px under line one: no room for the pen.
    const ink = page(400, 200, [...word(20, 30, 16), ...word(20, 62, 16), { x1: 120, y1: 52, x2: 124, y2: 66 }])
    const box = { x1: 10, y1: 25, x2: 250, y2: 55 }
    const paths = baselines(ink, box, box, 4)
    expect(paths).toHaveLength(2)
    for (const path of paths) expect(crossed(ink, path)).toBe(0)
  })

  it("reads steeply tilted, close-set lines along their tilt", () => {
    // Read level, the two lines' rows overlap; along the tilt there is a clear gap between them.
    const ink = page(400, 200, [...word(20, 30, 20, 1.2), ...word(20, 62, 20, 1.2)])
    const paths = baselines(ink, { x1: 10, y1: 25, x2: 310, y2: 80 }, { x1: 10, y1: 25, x2: 310, y2: 65 }, 4)
    expect(paths).toHaveLength(1)
    expect(crossed(ink, paths[0]!)).toBe(0)
    const [start, end] = ends(paths[0]!)
    expect(end[1] - start[1]).toBeGreaterThan(15)
  })

  it("is not stopped by one stroke joining this line to the next", () => {
    // A tail from line one runs down into a letter of line two, making them one stroke.
    const ink = page(400, 200, [...word(20, 30, 15), ...word(20, 62, 15), { x1: 60, y1: 45, x2: 62, y2: 66 }])
    const box = { x1: 10, y1: 25, x2: 240, y2: 55 }
    const paths = baselines(ink, box, box, 4)
    expect(paths).toHaveLength(1)
    expect(crossed(ink, paths[0]!)).toBeLessThanOrEqual(2)
  })
})
