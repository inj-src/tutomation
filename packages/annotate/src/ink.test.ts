import { describe, expect, it } from "vitest"

import { blankSpot, inkMap, leftSpot, overlapArea } from "./ink"

const blankPage = (width: number, height: number) => inkMap({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) })

describe("text placement", () => {
  const ink = blankPage(400, 400)
  const target = { x1: 100, y1: 100, x2: 200, y2: 120 }
  const size = { w: 80, h: 24 }

  it("puts a comment right next to its target on blank paper", () => {
    const { box } = blankSpot(ink, target, size)
    expect(Math.abs((box.y1 + box.y2) / 2 - 110)).toBeLessThan(30)
  })

  it("never covers a red mark already placed there", () => {
    const first = blankSpot(ink, target, size).box
    const second = blankSpot(ink, target, size, [first]).box
    expect(overlapArea(second, [first])).toBe(0)
  })

  it("moves a score off another score", () => {
    const part = { x1: 120, y1: 100, x2: 300, y2: 200 }
    const first = leftSpot(ink, part, size)
    const second = leftSpot(ink, part, size, [first])
    expect(overlapArea(second, [first])).toBe(0)
  })
})
