import { describe, expect, it } from "vitest"

import { plainDashes } from "./rules"

describe("plain dashes", () => {
  it("turns em and en dashes into a spaced hyphen", () => {
    expect(plainDashes("Good start—but show the unit")).toBe("Good start - but show the unit")
    expect(plainDashes("ভালো – তবে একক লেখো")).toBe("ভালো - তবে একক লেখো")
  })

  it("leaves ordinary hyphens alone", () => {
    expect(plainDashes("well-labelled diagram")).toBe("well-labelled diagram")
  })
})

describe("minus signs", () => {
  it("become a hyphen", () => {
    expect(plainDashes("1 − x")).toBe("1 - x")
  })
})
