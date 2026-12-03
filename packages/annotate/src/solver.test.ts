import { describe, expect, it, vi } from "vitest"

import { createSolver, firstScaleOf, type Canvas, type CanvasContext, type Platform } from "./solver"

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
      bezierCurveTo() {},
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

  it("puts the question given as text at the end of the instructions, where the cache can reach it", async () => {
    const questionText = "## Question\n\n(a) What is an ideal gas? (01)"
    const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }], questionText })
    expect(solver.instructions.trimEnd().endsWith(questionText)).toBe(true)
    expect(solver.instructions).not.toContain("The first image is the question")
    expect(solver.instructions).not.toContain("(image 1)")
    const blocks = await solver.prompt({ maxMarks: 2.5 })
    expect(blocks.map((b) => b.type)).toEqual(["text", "text", "image"])
    expect((blocks[1] as { text: string }).text).toContain("follow as images 1 to 1")
    await expect(createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] }).prompt({ maxMarks: 2.5 })).rejects.toThrow("needs the question")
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

    // Two scores (one per part): a script gets exactly one total
    await annotate.execute({
      page: 1,
      marks: [
        { kind: "score", box: { x1: 10, y1: 10, x2: 50, y2: 50 }, text: "1.5" },
        { kind: "score", box: { x1: 10, y1: 60, x2: 50, y2: 90 }, text: "1" },
      ],
    } as never)
    const perPart = await finish.execute({ marks: 2.5, summary: "ok", confidence: 0.9, flags: [] } as never)
    expect(String(perPart)).toContain("a script gets exactly one")
    expect(solver.result()).toBeNull()

    // One score of 2.5 but finish.marks is 2
    await annotate.execute({ page: 1, marks: [{ kind: "score", box: { x1: 10, y1: 10, x2: 50, y2: 90 }, text: "2.5" }] } as never)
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

  it("sends a total off the half-mark grid back once, and takes it when the solver repeats it", async () => {
    const { platform } = mockPlatform()
    const solver = createSolver({ platform, pages: [{ width: 400, height: 600 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const finish = (marks: number) => solver.tools.find((t) => t.name === "finish")!.execute({ marks, summary: "ok", confidence: 0.9, flags: [] } as never)
    await annotate.execute({ page: 1, marks: [{ kind: "score", box: { x1: 10, y1: 10, x2: 50, y2: 90 }, text: "1.25" }] } as never)

    expect(String(await finish(1.25))).toContain("not a multiple of 0.5")
    expect(solver.result()).toBeNull()
    // The distribution really gives a quarter mark: the same total again is accepted.
    expect(await finish(1.25)).toBe("Recorded.")
    expect(solver.result()?.marks).toBe(1.25)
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

    it("needs a strike and the exact comment for the script's flow, and no score on the page", async () => {
      const { solver, annotate, finish } = await setup("online-written")
      await annotate([score0, { kind: "comment", box: whole, text: "প্রশ্নের ক্রমানুসারে উত্তর করবে" }])
      const wrong = String(await finish(0, ["wrong-question"]))
      expect(wrong).toContain("strike")
      expect(wrong).toContain("প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে")
      expect(wrong).toContain("remove the score mark")
      await annotate([{ kind: "strike", box: whole }, { kind: "comment", box: whole, text: "প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে।" }])
      expect(await finish(0, ["wrong-question"])).toBe("Recorded.")
      expect(solver.result()?.flags).toEqual(["wrong-question"])
    })

    it("takes the English comment for a wrong question on an English-version paper script", async () => {
      const { annotate, finish } = await setup("saq")
      await annotate([{ kind: "strike", box: whole }, { kind: "comment", box: whole, text: "Answer according to the question order." }])
      expect(await finish(0, ["wrong-question"])).toBe("Recorded.")
    })

    it("accepts either version's comment for a typed answer", async () => {
      const { annotate, finish } = await setup("saq")
      await annotate([{ kind: "strike", box: whole }, { kind: "comment", box: whole, text: "The answers should be handwritten." }])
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

  it("writes a comment with no blank paper beside its writing in white space added below the page", async () => {
    // Writing edge to edge: a dark line every 8 px.
    const { platform } = mockPlatform((y) => (y % 8 === 0 ? 0 : 255))
    const solver = createSolver({ platform, pages: [{ width: 600, height: 240 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const finish = solver.tools.find((t) => t.name === "finish")!
    const marks = [
      { kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 90 }, text: "1" },
      { kind: "comment", box: { x1: 20, y1: 40, x2: 60, y2: 50 }, text: "$R = \\frac{1}{2} g t_1 t_2$" },
    ]
    expect(String(await annotate.execute({ page: 1, marks } as never))).toContain("white space added below the page")
    const [page] = solver.rendered()
    expect(page!.canvas.height).toBeGreaterThan(240)
    expect(page!.placed.find((p) => p.mark.kind === "comment")).toMatchObject({ extended: 1 })
    expect(await finish.execute({ marks: 1, summary: "s", confidence: 0.9, flags: [] } as never)).toBe("Recorded.")
  })

  it("sends back a comment that solves the question for the student", async () => {
    const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const score = { kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 90 }, text: "0" }
    const last = { x1: 13, y1: 3, x2: 52, y2: 17 }
    // What the solver wrote on a nearly blank answer (2026-11-29): the whole derivation.
    const solved = "$\\beta=90^\\circ-\\alpha$, $t_1=\\frac{2u\\sin\\alpha}{g}$\n$t_2=\\frac{2u\\cos\\alpha}{g}$\n$t_1t_2=\\frac{4u^2\\sin\\alpha\\cos\\alpha}{g^2}=\\frac{2R}{g}$\n$R=\\frac12gt_1t_2$"
    const reply = String(await annotate.execute({ page: 1, marks: [score, { kind: "comment", box: last, next: true, text: solved }] } as never))
    expect(reply).toMatch(/^Error: nothing was placed on page 1/)
    expect(reply).toContain("Do not solve the question")
    // The same solution split over several comments on the same writing.
    const split = solved.split("\n").map((text) => ({ kind: "comment", box: last, text }))
    expect(String(await annotate.execute({ page: 1, marks: [score, ...split] } as never))).toContain("comments on the same writing are at most")
    // Three missing points at the end of one part: a short note each, on the same lines.
    const notes = ["পাতিত পানি", "অ্যানোড ও ক্যাথোড বিক্রিয়া", "unit $\\text{m s}^{-2}$"].map((text) => ({ kind: "comment", box: last, text }))
    expect(String(await annotate.execute({ page: 1, marks: [score, ...notes] } as never))).toMatch(/^Page 1/)
    // But not five lines between them.
    const five = ["a", "b", "c", "d", "e"].map((text) => ({ kind: "comment", box: last, text }))
    expect(String(await annotate.execute({ page: 1, marks: [score, ...five] } as never))).toContain("comments on the same writing are at most")
    // A correction on a circled word inside that line is a different point.
    const circled = { kind: "comment", box: { x1: 30, y1: 5, x2: 36, y2: 12 }, text: "$2 + 1$" }
    const twoLines = "$(2m + r)(\\alpha^2 + 2) = 0$\n$(2m - r)^2 + 2n^2 = 0$ অথবা $2m + r = 0$"
    expect(String(await annotate.execute({ page: 1, marks: [score, circled, { kind: "comment", box: last, next: true, text: twoLines }] } as never))).toMatch(/^Page 1/)
    // The next step and the result is fine.
    const hint = "$t_1 t_2 = \\frac{4u^2 \\sin\\alpha \\cos\\alpha}{g^2}$\n$R = \\frac{1}{2} g t_1 t_2$"
    expect(String(await annotate.execute({ page: 1, marks: [score, { kind: "comment", box: last, next: true, text: hint }] } as never))).toMatch(/^Page 1/)
  })

  it("marks a blank script with 00 and a line of the sample answer", async () => {
    const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2.5 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const finish = (marks: number) => solver.tools.find((t) => t.name === "finish")!.execute({ marks, summary: "s", confidence: 0.95, flags: ["blank"] } as never)
    // Nothing on the page is no longer enough.
    expect(String(await finish(0))).toContain("a blank script still gets marked")
    const top = { x1: 5, y1: 3, x2: 60, y2: 15 }
    await annotate.execute({ page: 1, marks: [{ kind: "score", box: top, text: "0" }] } as never)
    expect(String(await finish(0))).toContain("add one comment")
    await annotate.execute({ page: 1, marks: [{ kind: "score", box: top, text: "0" }, { kind: "comment", box: top, next: true, text: "$R = \\frac{1}{2} g t_1 t_2$" }] } as never)
    expect(await finish(0)).toBe("Recorded.")
  })

  it("sends back a box off the page's 0–100 grid", async () => {
    const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const score = { kind: "score", box: { x1: 3, y1: 2, x2: 98, y2: 79 }, text: "1" }
    // What the solver wrote on 2026-12-01: drawn as a stray oval at the right edge.
    const reply = String(await annotate.execute({ page: 1, marks: [score, { kind: "circle", box: { x1: 261, y1: 39, x2: 275, y2: 45 } }] } as never))
    expect(reply).toMatch(/^Error: nothing was placed on page 1/)
    expect(reply).toContain("circle at x 261–275, y 39–45")
    expect(String(await solver.tools.find((t) => t.name === "zoom")!.execute({ page: 1, box: { x1: -5, y1: 0, x2: 50, y2: 50 } } as never))).toMatch(/^Error/)
    expect(String(await annotate.execute({ page: 1, marks: [score, { kind: "circle", box: { x1: 0, y1: 39, x2: 100, y2: 45 } }] } as never))).toMatch(/^Page 1/)
  })

  it("never lets a comment that cannot be typeset through", async () => {
    const solver = createSolver({ platform: mockPlatform().platform, pages: [{ width: 400, height: 600 }] })
    await solver.prompt({ reference: "REF", referenceMimeType: "image/png", maxMarks: 2 })
    const annotate = solver.tools.find((t) => t.name === "annotate")!
    const marks = [
      { kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 90 }, text: "1" },
      { kind: "comment", box: { x1: 20, y1: 40, x2: 60, y2: 50 }, text: "$\\frac{1$" },
    ]
    const reply = String(await annotate.execute({ page: 1, marks } as never))
    expect(reply).toMatch(/^Error: nothing was placed on page 1/)
    expect(reply).toContain("does not typeset")
  })
})


describe("zoom", () => {
  const tools = (pages: { width: number; height: number }[], zoom?: "auto" | "on" | "off") =>
    createSolver({ platform: mockPlatform().platform, pages, options: { snap: true, previewGrid: false, zoom } })
  it("is not offered on short-answer scans, which are already shown at full size", () => {
    const solver = tools([{ width: 800, height: 398 }], "auto")
    expect(solver.tools.map((t) => t.name)).not.toContain("zoom")
    expect(solver.instructions).not.toMatch(/zoom/)
    expect(solver.instructions).toMatch(/\n3\. Call `annotate`[\s\S]*\n4\. Call `finish`/)
  })
  it("is offered when a page is large, like a phone photo", () => {
    const solver = tools([{ width: 800, height: 398 }, { width: 3000, height: 4000 }], "auto")
    expect(solver.tools.map((t) => t.name)).toContain("zoom")
    expect(solver.instructions).toMatch(/call `zoom`/)
  })
  it("can be forced either way", () => {
    expect(tools([{ width: 800, height: 398 }], "on").tools.map((t) => t.name)).toContain("zoom")
    expect(tools([{ width: 3000, height: 4000 }], "off").tools.map((t) => t.name)).not.toContain("zoom")
  })
})

describe("compact grading", () => {
  const pages = [{ width: 400, height: 200 }]
  const options = { snap: true, previewGrid: false, compactGrade: true, palette: true }
  const line = ["u", 12, 23, 31, 38, "#1"]

  it("validates before placing marks and expands a comment at its underline", async () => {
    const solver = createSolver({ platform: mockPlatform((y) => y === 65 ? 0 : 255).platform, pages, options, commentPalette: ["$PV=RT$"] })
    await solver.prompt({ reference: "REF", maxMarks: 2.5 })
    expect(solver.tools.map((tool) => tool.name)).toEqual(["rotate", "zoom", "grade"])
    const grade = (input: object) => solver.tools.find((tool) => tool.name === "grade")!.execute(input as never)
    expect(await grade({ m: 1, c: 0.6, a: [["c", 1, 2, 101, 4, "#1"]] })).toContain("Off the page")
    expect(await grade({ m: 1, c: 0.6, a: [["u", 1, 2, 3, 4, "#2"]] })).toContain("unknown comment code")
    expect(await grade({ m: 1, c: 0.6, a: [["c", 1, 2, 3, 4, "$\\frac{1$"]] })).toContain("does not typeset")
    expect(await grade({ m: 1, c: 0.6, a: [["n", 1, 2, 3, 4, "$x$\n$y$\n$z$"]] })).toContain("Too long")
    expect(await grade({ m: 1, c: 0.6, a: [line], f: ["other"] })).toContain("listed flags")
    expect(await grade({ m: 3, c: 0.6, a: [line] })).toContain("between 0 and 2.5")
    expect(await grade({ m: 1, c: 0.59, a: [line] })).toContain("summary")
    expect(solver.pages()[0]!.marks).toEqual([])
    expect(solver.result()).toBeNull()

    const nextLine = ["n", 12, 53, 31, 63, "#1\n$V=RT/P$"]
    expect(await grade({ m: 1, c: 0.6, a: [line, nextLine] })).toBe("Recorded.")
    expect(solver.result()).toEqual({ marks: 1, confidence: 0.6, summary: "", flags: [] })
    const box = { x1: 12, y1: 23, x2: 31, y2: 38 }
    expect(solver.pages()[0]!.marks).toEqual([
      { kind: "underline", box }, { kind: "comment", box, text: "$PV=RT$" }, expect.objectContaining({ kind: "comment", next: true, text: "$PV=RT$\n$V=RT/P$" }), expect.objectContaining({ kind: "score", text: "1" }),
    ])
  })

  it("checks the total against per-point credit with compactSteps", async () => {
    const solver = createSolver({ platform: mockPlatform(() => 255).platform, pages, options: { ...options, compactSteps: true } })
    await solver.prompt({ reference: "REF", maxMarks: 2.5 })
    const tool = solver.tools.find((t) => t.name === "grade")!
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(["p", "m", "c", "a", "f", "s"])
    expect(solver.instructions).toContain("one row per point of the sample answer's mark distribution")
    const grade = (input: object) => tool.execute(input as never)
    expect(await grade({ p: [], m: 1, c: 0.8, a: [line] })).toContain("one row per point")
    expect(await grade({ p: [[1.5, 1, "too much"]], m: 1.5, c: 0.8, a: [line] })).toContain("from 0 to the credit available")
    expect(await grade({ p: [[1, 1, "law right"], [0, 1.5, "wrong sign"]], m: 1.5, c: 0.8, a: [line] })).toContain("must equal the sum")
    expect(await grade({ p: [[1, 1, "law right"], [0.5, 1.5, "wrong sign"]], m: 1.5, c: 0.8, a: [line] })).toBe("Recorded.")
  })

  it("keeps next-line comments and the score on the first page of an ordinary answer", async () => {
    const solver = createSolver({ platform: mockPlatform().platform, pages: [...pages, ...pages], options })
    const grade = solver.tools.find((tool) => tool.name === "grade")!
    await solver.prompt({ reference: "REF", maxMarks: 2.5 })
    expect(grade.execute({ m: 1, c: 0.8, a: [[line]] } as never)).toContain("each script page")
    const annotations = [
      [["k", 1, 2, 3, 4]],
      [["n", 10, 20, 30, 40, "$PV=RT$"]],
    ]
    expect(grade.execute({ m: 1, c: 0.8, a: annotations } as never)).toBe("Recorded.")
    expect(solver.pages().map((page) => page.marks.map((mark) => mark.kind))).toEqual([["correct", "score"], ["comment"]])
    expect(solver.pages()[1]!.marks[0]).toMatchObject({ next: true, text: "$PV=RT$" })
  })

  it("preserves blank, rejected and flat-colour grading rules", async () => {
    const make = async (fill = 255) => {
      const solver = createSolver({ platform: mockPlatform(fill).platform, pages, options, flow: "saq" })
      await solver.prompt({ reference: "REF", maxMarks: 2.5 })
      const grade = solver.tools.find((tool) => tool.name === "grade")!
      return { solver, record: (a: unknown[], f: string[]) => grade.execute({ m: 0, c: 0.55, a, f, s: "See the annotation." } as never) }
    }
    const rejected = await make()
    expect(rejected.record([["s", 1, 2, 95, 95]], ["wrong-question"])).toContain("word for word")
    expect(rejected.record([["s", 1, 2, 95, 95], ["m", 1, 2, 95, 95, "Answer according to the question order."]], ["wrong-question"])).toBe("Recorded.")
    expect(rejected.solver.pages()[0]!.marks.map((mark) => mark.kind)).toEqual(["strike", "comment"])
    const blank = await make()
    expect(blank.record([], ["blank"])).toContain("key line")
    expect(blank.record([["m", 5, 3, 95, 18, "$PV=RT$"]], ["blank"])).toBe("Recorded.")
    expect(blank.solver.pages()[0]!.marks.map((mark) => mark.kind)).toEqual(["comment", "score"])
    const flat = await make(0)
    expect(flat.record([], [])).toBe("Recorded.")
    expect(flat.solver.result()?.flags).toEqual(["upload-error"])
    expect(flat.solver.pages()[0]!.marks.map((mark) => mark.kind)).toEqual(["comment", "score"])
  })
})

it("uses the slim instructions only for a single-page SAQ with a known language", () => {
  const platform = mockPlatform().platform
  const page = { width: 400, height: 200 }
  const options = { snap: true, previewGrid: false, slimPrompt: true }
  const slim = createSolver({ platform, pages: [page], options, flow: "saq", questionLanguage: "english" }).instructions
  expect(slim).toContain("Write in English")
  expect(slim).not.toContain("প্রশ্নের ক্রমানুসারে উত্তর করবে")
  for (const [pages, flow] of [[[page], "online-written"], [[page, page], "saq"]] as const) {
    expect(createSolver({ platform, pages: [...pages], options, flow, questionLanguage: "english" }).instructions).toContain("প্রশ্নের ক্রমানুসারে উত্তর করবে")
  }
  expect(createSolver({ platform, pages: [page], options, flow: "saq" }).instructions).toContain("প্রশ্নের ক্রমানুসারে উত্তর করবে")
})

describe("firstScaleOf", () => {
  it("enlarges a short-answer scan, but never past FIRST_MAX_PX and never below full size", () => {
    expect(firstScaleOf({ width: 800, height: 398 }, 2)).toBe(2)
    expect(firstScaleOf({ width: 1200, height: 900 }, 2)).toBeCloseTo(1600 / 1200)
    expect(firstScaleOf({ width: 3000, height: 4000 }, 2)).toBe(1)
    expect(firstScaleOf({ width: 800, height: 398 })).toBe(1)
  })

  it("trims the scale to whole 32 px tiles when asked", () => {
    const scale = firstScaleOf({ width: 800, height: 398 }, 2, true)
    const tiles = (side: number) => (side * scale + 52) / 32
    expect(scale).toBeLessThan(2)
    expect(Math.ceil(tiles(800)) * Math.ceil(tiles(398))).toBe(51 * 26)
    expect(Number.isInteger(tiles(398))).toBe(true)
    expect(firstScaleOf({ width: 3000, height: 4000 }, 2, true)).toBe(1)
  })
})
