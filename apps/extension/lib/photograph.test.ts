import { describe, expect, it, vi } from "vitest"

import type { Evaluation } from "./messages"
import { photographReference } from "./portal"

const shown = { referenceRect: { x: 0, y: 100, width: 800, height: 500 }, visibility: "visible" } as Evaluation
const png = new Uint8Array([137, 80, 78, 71])

describe("photographReference", () => {
  for (const visibility of ["visible", "hidden"] as const) {
    it(`draws the question in the page, never a screenshot, when the tab is ${visibility}`, async () => {
      const take = { draw: vi.fn(async () => png), screenshot: vi.fn(async () => new Uint8Array([1])) }
      expect(await photographReference(7, { ...shown, visibility }, take)).toEqual({ bytes: png, drawn: true })
      expect(take.draw).toHaveBeenCalledWith(7)
      expect(take.screenshot).not.toHaveBeenCalled()
    })
  }

  it("screenshots the region when the drawing fails or takes too long", async () => {
    const take = { draw: vi.fn(async () => Promise.reject(new Error("Drawing the question took longer than 60s."))), screenshot: vi.fn(async () => png) }
    expect(await photographReference(7, shown, take)).toEqual({ bytes: png, drawn: false })
    expect(take.screenshot).toHaveBeenCalledWith(7, shown.referenceRect)
  })

  it("takes nothing when the page showed no question", async () => {
    const take = { draw: vi.fn(async () => png), screenshot: vi.fn(async () => png) }
    expect(await photographReference(7, { ...shown, referenceRect: null }, take)).toBeNull()
    expect(take.draw).not.toHaveBeenCalled()
  })
})
