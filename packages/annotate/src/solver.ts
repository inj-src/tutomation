import { drawGrid, GRID_MARGIN } from "./grid"
import { inkMap, isSingleColour, type InkMap } from "./ink"
import { coverage, CROWDED, drawMarks, placeMarks, type PlacedMark } from "./render"
import { FLAGS, plainDashes, REJECTIONS, rejectionComments, sameComment, UPLOAD_ERROR_COMMENT, type ScriptFlow } from "./rules"
import { SOLVER_INSTRUCTIONS } from "./solver-prompt"
import { toPx, type Ctx2D, type GridBox, type Mark } from "./types"

/**
 * The solver's page state and tools, shared by the Node prototype and the
 * extension. Each side supplies a `Platform` (its canvas implementation) and
 * runs the tools with its own libfx agent.
 */

/** A drawable image: a decoded image or a canvas. */
export interface Drawable {
  width: number
  height: number
}

export interface Canvas extends Drawable {
  getContext(type: "2d"): CanvasContext
}

/** The 2D context calls the solver needs beyond the renderer's `Ctx2D`. */
export interface CanvasContext extends Ctx2D {
  translate(x: number, y: number): void
  rotate(angle: number): void
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
  drawImage(image: unknown, ...args: number[]): void
  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray }
}

export interface Platform {
  createCanvas(width: number, height: number): Canvas
  /** Base64 of the canvas as PNG or JPEG (quality 0–1 for JPEG, defaults to 0.92). */
  encode(canvas: Canvas, format: "png" | "jpeg", quality?: number): Promise<string>
}

/** Images sent to the model use JPEG (5–6× smaller than lossless PNG, preventing libfx image eviction). */
const MODEL_JPEG_QUALITY = 0.82

/** What the solver is told when a page has no blank paper left for some comments. */
const crowdedAdvice = (page: number, texts: string[]) =>
  `Page ${page} has no blank paper left for ${texts.length === 1 ? "this comment" : "these comments"}, so ${texts.length === 1 ? "it is" : "they are"} written over the student's writing: ${texts.map((t) => `"${t}"`).join(", ")}. Shorten each to about 6 words, merge two into one, or drop the least important (its point can go in another comment), and call annotate for page ${page} again with all its marks.`

export interface SolverOptions {
  /** Tighten marks to the student's ink. */
  snap: boolean
  /** Show the grid on the pages `annotate` returns (otherwise they show exactly what is submitted). */
  previewGrid: boolean
}

export const DEFAULT_SOLVER_OPTIONS: SolverOptions = { snap: true, previewGrid: false }

export interface SolverResult {
  marks: number
  summary: string
  confidence: number
  flags: string[]
}

type Rotation = 0 | 90 | 180 | 270

interface Page {
  image: Drawable
  rotation: Rotation
  /** The solver's marks. */
  marks: Mark[]
  /** Marks placed by code, not the solver: the comment on a single-colour page. */
  fixed: Mark[]
  ink?: InkMap
  /** Comments the last \`annotate\` had to write over the student's writing. */
  crowded?: string[]
}

/** A tool result with images, in libfx's shape (`libfx.tool-result`). */
interface ImageResult {
  type: "libfx.tool-result"
  text: string
  images: { type: "image"; mimeType: string; data: string }[]
}

const FULL_PAGE: GridBox = { x1: 0, y1: 0, x2: 100, y2: 100 }

const box = {
  type: "object",
  properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" } },
  required: ["x1", "y1", "x2", "y2"],
  additionalProperties: false,
}

export function createSolver(input: {
  platform: Platform
  pages: Drawable[]
  options?: SolverOptions
  /** Called once `finish` has recorded the result, so the host can end the turn without a closing message. */
  onFinish?: () => void
}) {
  const { platform, onFinish } = input
  const options = input.options ?? DEFAULT_SOLVER_OPTIONS
  const pages: Page[] = input.pages.map((image) => ({ image, rotation: 0, marks: [], fixed: [] }))
  let result: SolverResult | null = null
  let maxMarks: number | undefined
  let flow: ScriptFlow | undefined
  /** Whether \`finish\` has already sent crowded comments back once. */
  let pushedBack = false
  /** Pages that arrived as one flat colour (upload faults), 1-based. */
  const flat = () => pages.flatMap((p, i) => (p.fixed.length ? [i + 1] : []))

  const pageOf = (n: unknown) => {
    const page = pages[Number(n) - 1]
    if (!page) throw new Error(`There is no page ${n}; pages are 1 to ${pages.length}.`)
    return page
  }

  function upright(page: Page) {
    const turned = page.rotation === 90 || page.rotation === 270
    const w = turned ? page.image.height : page.image.width
    const h = turned ? page.image.width : page.image.height
    const canvas = platform.createCanvas(w, h)
    const ctx = canvas.getContext("2d")
    ctx.translate(w / 2, h / 2)
    ctx.rotate((page.rotation * Math.PI) / 180)
    ctx.drawImage(page.image, -page.image.width / 2, -page.image.height / 2)
    // Marks are drawn on this canvas later, in plain page pixels.
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    return canvas
  }

  function inkOf(page: Page) {
    if (!page.ink) {
      const canvas = upright(page)
      page.ink = inkMap(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height))
    }
    return page.ink
  }

  /** The page (or a crop of it) on white margins with the labelled grid. */
  function withGrid(source: Canvas, units: GridBox, scale = 1) {
    const w = Math.round(source.width * scale)
    const h = Math.round(source.height * scale)
    const canvas = platform.createCanvas(w + GRID_MARGIN * 2, h + GRID_MARGIN * 2)
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = "white"
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(source, GRID_MARGIN, GRID_MARGIN, w, h)
    drawGrid(ctx, { x1: GRID_MARGIN, y1: GRID_MARGIN, x2: GRID_MARGIN + w, y2: GRID_MARGIN + h }, units)
    return canvas
  }

  function rendered(page: Page): { canvas: Canvas; placed: PlacedMark[] } {
    const canvas = upright(page)
    const ctx = canvas.getContext("2d")
    const placed = placeMarks(ctx, inkOf(page), [...page.fixed, ...page.marks], { snap: options.snap })
    drawMarks(ctx, placed)
    return { canvas, placed }
  }

  const image = async (text: string, canvas: Canvas): Promise<ImageResult> => ({
    type: "libfx.tool-result",
    text,
    images: [{ type: "image", mimeType: "image/jpeg", data: await platform.encode(canvas, "jpeg", MODEL_JPEG_QUALITY) }],
  })

  const tools = [
    {
      name: "rotate",
      description: "Turns a page clockwise by 90, 180 or 270 degrees from its current orientation and returns it upright with the grid. Marks on that page are cleared.",
      inputSchema: { type: "object", properties: { page: { type: "integer" }, degrees: { enum: [90, 180, 270] } }, required: ["page", "degrees"], additionalProperties: false },
      idempotent: false,
      async execute({ page: n, degrees }: { page: number; degrees: Rotation }) {
        const page = pageOf(n)
        page.rotation = ((page.rotation + degrees) % 360) as Rotation
        page.marks = []
        page.ink = undefined
        return image(`Page ${n} rotated; it is now shown as it stands.`, withGrid(upright(page), FULL_PAGE))
      },
    },
    {
      name: "zoom",
      description: "Returns a region of a page enlarged, with a finer grid labelled in the same page units.",
      inputSchema: { type: "object", properties: { page: { type: "integer" }, box }, required: ["page", "box"], additionalProperties: false },
      idempotent: true,
      async execute({ page: n, box: units }: { page: number; box: GridBox }) {
        const source = upright(pageOf(n))
        const px = toPx(units, source.width, source.height)
        const w = Math.max(1, px.x2 - px.x1)
        const h = Math.max(1, px.y2 - px.y1)
        const crop = platform.createCanvas(w, h)
        crop.getContext("2d").drawImage(source, px.x1, px.y1, w, h, 0, 0, w, h)
        const scale = Math.min(3, 900 / w, 900 / h)
        const shown = { x1: Math.min(units.x1, units.x2), y1: Math.min(units.y1, units.y2), x2: Math.max(units.x1, units.x2), y2: Math.max(units.y1, units.y2) }
        return image(`Page ${n}, x ${shown.x1}–${shown.x2}, y ${shown.y1}–${shown.y2}, enlarged ${scale.toFixed(1)}×.`, withGrid(crop, shown, scale))
      },
    },
    {
      name: "annotate",
      description:
        "Sets all marks for one page, replacing earlier marks on it. Ink-snapping and blank-space placement run automatically. Set preview=true only when you want the rendered page image back to visually check a crowded layout.",
      inputSchema: {
        type: "object",
        properties: {
          page: { type: "integer" },
          marks: {
            type: "array",
            items: {
              type: "object",
              properties: { kind: { enum: ["underline", "circle", "tick", "cross", "correct", "strike", "comment", "score"] }, box, text: { type: "string" } },
              required: ["kind", "box"],
              additionalProperties: false,
            },
          },
          preview: { type: "boolean" },
        },
        required: ["page", "marks"],
        additionalProperties: false,
      },
      idempotent: false,
      async execute({ page: n, marks, preview = false }: { page: number; marks: Mark[]; preview?: boolean }) {
        const page = pageOf(n)
        if (page.fixed.length) return `Page ${n} is a single-colour page (an upload fault) and is already marked; leave it as it is.`
        // Hard rule: no em or en dashes in anything written on the page.
        page.marks = marks.map((m) => (m.text ? { ...m, text: plainDashes(m.text) } : m))
        const { canvas, placed } = rendered(page)
        const snappable = placed.filter((p) => ["underline", "circle", "tick", "cross"].includes(p.mark.kind))
        const snapped = snappable.filter((p) => p.snapped).length
        const ink = inkOf(page)
        page.crowded = placed.filter((p) => p.mark.kind === "comment" && p.textBox && coverage(ink, p.textBox) > CROWDED).map((p) => p.mark.text ?? "")
        const note = [
          `Page ${n}: ${marks.length} marks placed`,
          ...(snappable.length ? [`(${snapped}/${snappable.length} snapped to ink)`] : []),
        ].join(" ")
        if (page.crowded.length) {
          return image(`${note}. ${crowdedAdvice(n, page.crowded)}`, options.previewGrid ? withGrid(canvas, FULL_PAGE) : canvas)
        }
        if (preview) return image(`${note}. Check that each sits cleanly on the writing it is about.`, options.previewGrid ? withGrid(canvas, FULL_PAGE) : canvas)
        return `${note}.`
      },
    },
    {
      name: "finish",
      description: "Ends grading with the total marks and your assessment.",
      inputSchema: {
        type: "object",
        properties: {
          marks: { type: "number" },
          summary: { type: "string" },
          confidence: { type: "number" },
          flags: { type: "array", items: { enum: [...FLAGS] } },
        },
        required: ["marks", "summary", "confidence", "flags"],
        additionalProperties: false,
      },
      idempotent: false,
      execute(input: SolverResult) {
        if (maxMarks !== undefined && (input.marks < 0 || input.marks > maxMarks)) {
          return `Error: marks (${input.marks}) must be between 0 and ${maxMarks}. Fix and call finish again.`
        }
        const allFlat = flat().length === pages.length
        if (allFlat && input.marks !== 0) return "Error: every page is a single-colour upload fault, so marks must be 0. Call finish again."
        const totalMarksCount = pages.reduce((n, p) => n + p.marks.length, 0)
        if (totalMarksCount === 0 && !input.flags.includes("blank") && !allFlat) {
          return "Error: no marks placed on any page. Annotate at least one page before calling finish."
        }
        const marks = pages.flatMap((p) => p.marks)
        const rejected = REJECTIONS.filter((r) => input.flags.includes(r))
        if (marks.some((m) => m.kind === "strike") && !rejected.length) {
          return `Error: a strike is only for an answer rejected outright; add its flag (${REJECTIONS.join(", ")}) or use cross/underline instead.`
        }
        for (const rejection of rejected) {
          const texts = rejectionComments(rejection, flow)
          const problems = [
            ...(input.marks !== 0 ? ["marks must be 0"] : []),
            ...(!marks.some((m) => m.kind === "strike") ? ["strike the answer through with a `strike` mark"] : []),
            ...(!marks.some((m) => m.kind === "comment" && texts.some((t) => sameComment(m.text ?? "", t)))
              ? [`add the comment ${texts.map((t) => `"${t}"`).join(" or ")}, word for word`]
              : []),
          ]
          if (problems.length) return `Error: the "${rejection}" flag means: ${problems.join("; ")}. Fix and call finish again.`
        }
        const scores = pages.flatMap((p) => p.marks.filter((m) => m.kind === "score").map((m) => Number(m.text))).filter(Number.isFinite)
        if (scores.length > 0) {
          const sum = +scores.reduce((a, b) => a + b, 0).toFixed(2)
          if (Math.abs(sum - input.marks) > 0.01) {
            return `Error: your score marks on the pages (${scores.join(" + ")} = ${sum}) do not match finish.marks (${input.marks}). Fix the score marks or total and call finish again.`
          }
        }
        // Crowded comments are sent back once: a second attempt is accepted as the best the page allows.
        const crowded = pages.map((p, i) => ({ n: i + 1, texts: p.crowded ?? [] })).filter((p) => p.texts.length)
        if (crowded.length && !pushedBack) {
          pushedBack = true
          return `Error: ${crowded.map((p) => crowdedAdvice(p.n, p.texts)).join(" ")} Then call finish again.`
        }
        input = { ...input, summary: plainDashes(input.summary) }
        result = flat().length && !input.flags.includes("upload-error") ? { ...input, flags: [...input.flags, "upload-error"] } : input
        // Let the tool call complete first, then the host may end the turn.
        if (input && onFinish) setTimeout(onFinish, 0)
        return "Recorded."
      },
    },
  ]

  return {
    tools,
    instructions: SOLVER_INSTRUCTIONS,

    /** The first prompt: static per-question prefix (maxMarks + reference) first for prompt caching, then pages as JPEG. */
    async prompt(input: { reference: string; referenceMimeType: string; maxMarks: number; note?: string; flow?: ScriptFlow }) {
      maxMarks = input.maxMarks
      flow = input.flow
      for (const page of pages) {
        const canvas = upright(page)
        if (!isSingleColour(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height))) continue
        page.fixed = [{ kind: "comment", box: { x1: 10, y1: 40, x2: 90, y2: 60 }, text: UPLOAD_ERROR_COMMENT }]
      }
      // Nothing to grade at all: the score goes on the first page too.
      if (flat().length === pages.length) pages[0]!.fixed.push({ kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 30 }, text: "0" })
      const pageImages = await Promise.all(pages.map((p) => platform.encode(withGrid(upright(p), FULL_PAGE), "jpeg", MODEL_JPEG_QUALITY)))
      return [
        {
          type: "text" as const,
          text: `Maximum marks for this question: ${input.maxMarks}. Image 1 is the question and sample answer.`,
        },
        { type: "image" as const, mimeType: input.referenceMimeType, data: input.reference },
        {
          type: "text" as const,
          text: [
            `The script has ${pages.length} page(s): pages 1 to ${pages.length} follow as images 2 to ${pages.length + 1}.`,
            ...(input.flow === "saq" ? ["It is an in-branch script: written on paper and scanned."] : []),
            ...(input.flow === "online-written" ? ["It is an online written script: photos the student took on a phone and uploaded."] : []),
            ...(flat().length
              ? [`Page(s) ${flat().join(", ")} arrived as one flat colour (an upload fault); they are already marked for the teacher, so do not annotate them${flat().length === pages.length ? ". Nothing else can be graded: call finish with marks 0" : ""}.`]
              : []),
            ...(input.note ? [`The teacher reviewed an earlier attempt and says: "${input.note}". Take this into account.`] : []),
          ].join(" "),
        },
        ...pageImages.map((data) => ({ type: "image" as const, mimeType: "image/jpeg", data })),
      ]
    },

    /** The solver's `finish` call, or null if it never called it. */
    result: () => result,

    /** Every page rendered as it will be submitted (no grid), with what was snapped. */
    rendered: () => pages.map((page) => rendered(page)),

    /** Rotation and marks per page, for saving and later re-rendering. */
    pages: () => pages.map((p, i) => ({ page: i + 1, rotation: p.rotation, marks: [...p.fixed, ...p.marks] })),
  }
}
