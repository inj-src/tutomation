import { describe, expect, it, vi } from "vitest"

import { createSolver, type Canvas, type CanvasContext, type Platform } from "./solver"

/** `fill` is every channel of every pixel the pages read back as (255 white paper, 0 a black upload fault), or that value per row. */
function mockPlatform(fill: number | ((y: number) => number) = 255): { platform: Platform; encodedFormats: string[] } {
  const encodedFormats: string[] = []
  const makeCanvas = (width: number, height: number): Canvas => {
    const ctx: CanvasContext = {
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
      translate() {},
      rotate() {},
      setTransform() {},
      drawImage() {},
      getImageData: (_x, _y, w, h) => {
        const data = new Uint8ClampedArray(w * h * 4)
        for (let y = 0; y < h; y++) data.fill(typeof fill === "number" ? fill : fill(y), y * w * 4, (y + 1) * w * 4)
        return { width: w, height: h, data }
      },
      lineWidth: 2,
      lineCap: "round",
      lineJoin: "round",
      strokeStyle: "",
      fillStyle: "",
      globalAlpha: 1,
      font: "",
      textAlign: "left",
      textBaseline: "middle",
    }
    return { width, height, getContext: () => ctx }
  }
  return {
    encodedFormats,
    platform: {
      createCanvas: makeCanvas,
      encode: async (_canvas, format, quality) => {
        encodedFormats.push(`${format}:${quality ?? "default"}`)
        return "AA=="
      },
    },
  }
}

describe("createSolver", () => {
  it("puts the static reference prefix first and encodes pages as JPEG", async () => {
    const { platform, encodedFormats } = mockPlatform()
    const solver = createSolver({ platform, pages: [{ width: 400, height: 600 }] })
    const blocks = await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 10 })
    expect(blocks[0]).toMatchObject({ type: "text" })
    expect((blocks[0] as { text: string }).text).not.toContain("1 page")
    expect(blocks[1]).toEqual({ type: "image", mimeType: "image/png", data: "REF" })
    expect(blocks[3]).toEqual({ type: "image", mimeType: "image/jpeg", data: "AA==" })
    expect(encodedFormats).toEqual(["jpeg:0.82"])
  })

  it("returns compact text from annotate by default and an image only when preview=true", async () => {
    const { platform } = mockPlatform()
    const solver = createSolver({ platform, pages: [{ width: 400, height: 600 }] })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const compact = await annotate.execute({ page: 1, marks: [{ kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 50 }, text: "2" }] } as never)
    expect(typeof compact).toBe("string")
    const visual = await annotate.execute({ page: 1, marks: [{ kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 50 }, text: "2" }], preview: true } as never)
    expect(visual).toMatchObject({ type: "libfx.tool-result", images: [{ mimeType: "image/jpeg" }] })
  })

  it("rejects finish when score marks disagree with finish.marks or marks are out of range", async () => {
    const { platform } = mockPlatform()
    const onFinish = vi.fn()
    const solver = createSolver({ platform, pages: [{ width: 400, height: 600 }], onFinish })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const finish = solver.tools.find((t) => t.name === "finish")!

    // No marks placed yet (and not flagged blank)
    const noMarks = await finish.execute({ marks: 2.5, summary: "ok", confidence: 0.9, flags: [] } as never)
    expect(String(noMarks)).toContain("Error: no marks")
    expect(solver.result()).toBeNull()

    // Score marks sum to 2.5 but finish.marks is 2
    await annotate.execute({
      page: 1,
      marks: [
        { kind: "score", box: { x1: 10, y1: 10, x2: 50, y2: 50 }, text: "1.5" },
        { kind: "score", box: { x1: 10, y1: 60, x2: 50, y2: 90 }, text: "1" },
      ],
    } as never)
    const mismatch = await finish.execute({ marks: 2, summary: "ok", confidence: 0.9, flags: [] } as never)
    expect(String(mismatch)).toContain("do not match finish.marks")
    expect(solver.result()).toBeNull()

    // Out of range
    const over = await finish.execute({ marks: 3, summary: "ok", confidence: 0.9, flags: [] } as never)
    expect(String(over)).toContain("must be between 0 and 2.5")
    expect(solver.result()).toBeNull()

    // Consistent total succeeds
    const ok = await finish.execute({ marks: 2.5, summary: "ok", confidence: 0.9, flags: [] } as never)
    expect(ok).toBe("Recorded.")
    expect(solver.result()?.marks).toBe(2.5)
  })

  describe("rejected answers", () => {
    const setup = async (flow?: "saq" | "online-written") => {
      const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] })
      await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5, flow })
      const tool = (name: string) => solver.tools.find((t) => t.name === name)!
      const annotate = (marks: object[]) => tool("annotate").execute({ page: 1, marks } as never)
      const finish = (marks: number, flags: string[]) => tool("finish").execute({ marks, summary: "s", confidence: 0.9, flags } as never)
      return { solver, annotate, finish }
    }
    const whole = { x1: 5, y1: 5, x2: 95, y2: 95 }
    const score0 = { kind: "score", box: whole, text: "0" }

    it("needs a strike, 00 and the exact comment for the script's flow", async () => {
      const { solver, annotate, finish } = await setup("online-written")
      await annotate([score0, { kind: "comment", box: whole, text: "প্রশ্নের ক্রমানুসারে উত্তর করবে" }])
      const wrong = String(await finish(0, ["wrong-question"]))
      expect(wrong).toContain("strike")
      expect(wrong).toContain("প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে")
      await annotate([score0, { kind: "strike", box: whole }, { kind: "comment", box: whole, text: "প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে।" }])
      expect(await finish(0, ["wrong-question"])).toBe("Recorded.")
      expect(solver.result()?.flags).toEqual(["wrong-question"])
    })

    it("accepts either version's comment for a typed answer", async () => {
      const { annotate, finish } = await setup("saq")
      await annotate([score0, { kind: "strike", box: whole }, { kind: "comment", box: whole, text: "The answers should be handwritten." }])
      expect(await finish(0, ["not-handwritten"])).toBe("Recorded.")
    })

    it("keeps a strike for rejected answers only", async () => {
      const { annotate, finish } = await setup("saq")
      await annotate([{ kind: "score", box: whole, text: "1" }, { kind: "strike", box: whole }])
      expect(String(await finish(1, []))).toContain("only for an answer rejected outright")
    })
  })

  it("marks a single-colour page itself and flags the upload fault", async () => {
    const solver = createSolver({ platform: mockPlatform(0).platform, pages: [{ width: 400, height: 600 }] })
    const blocks = await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5 })
    expect(JSON.stringify(blocks)).toContain("one flat colour")
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    expect(String(await annotate.execute({ page: 1, marks: [] } as never))).toContain("already marked")
    const finish = solver.tools.find((t) => t.name === "finish")!
    expect(String(await finish.execute({ marks: 1, summary: "s", confidence: 0.5, flags: [] } as never))).toContain("marks must be 0")
    expect(await finish.execute({ marks: 0, summary: "s", confidence: 0.5, flags: [] } as never)).toBe("Recorded.")
    expect(solver.result()?.flags).toEqual(["upload-error"])
    const marks = solver.pages()[0]!.marks
    expect(marks.map((m) => m.text)).toEqual(["Please Contact with-01313368707/01713236955", "0"])
  })

  it("sends comments written over the writing back once before finishing", async () => {
    // Writing edge to edge: a dark line every 8 px.
    const { platform } = mockPlatform((y) => (y % 8 === 0 ? 0 : 255))
    const solver = createSolver({ platform, pages: [{ width: 600, height: 240 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const finish = solver.tools.find((t) => t.name === "finish")!
    const marks = [
      { kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 90 }, text: "1" },
      { kind: "comment", box: { x1: 20, y1: 40, x2: 60, y2: 50 }, text: "Show the radical chain steps here" },
    ]
    const placed = await annotate.execute({ page: 1, marks } as never)
    expect(placed).toMatchObject({ text: expect.stringContaining("no blank paper") })
    const input = { marks: 1, summary: "s", confidence: 0.9, flags: [] }
    expect(await finish.execute(input as never)).toMatch(/^Error: Page 1 has no blank paper/)
    expect(await finish.execute(input as never)).toBe("Recorded.")
  })
})

