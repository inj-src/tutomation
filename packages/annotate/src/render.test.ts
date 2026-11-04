import { describe, expect, it } from "vitest"

import { formatMark } from "./render"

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
