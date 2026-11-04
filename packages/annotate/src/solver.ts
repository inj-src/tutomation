import { drawGrid, GRID_MARGIN } from "./grid"
import { inkMap, type InkMap } from "./ink"
import { drawMarks, placeMarks, type PlacedMark } from "./render"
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
  /** Base64 of the canvas as PNG (for the model) or JPEG (for the portal). */
  encode(canvas: Canvas, format: "png" | "jpeg"): Promise<string>
}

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
  marks: Mark[]
  ink?: InkMap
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
  const pages: Page[] = input.pages.map((image) => ({ image, rotation: 0, marks: [] }))
  let result: SolverResult | null = null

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
    const placed = placeMarks(ctx, inkOf(page), page.marks, { snap: options.snap })
    drawMarks(ctx, placed)
    return { canvas, placed }
  }

  const image = async (text: string, canvas: Canvas): Promise<ImageResult> => ({
    type: "libfx.tool-result",
    text,
    images: [{ type: "image", mimeType: "image/png", data: await platform.encode(canvas, "png") }],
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
      description: options.previewGrid
        ? "Sets all marks for one page, replacing earlier marks on it, and returns the page with the marks drawn and the grid."
        : "Sets all marks for one page, replacing earlier marks on it, and returns the page exactly as it will be submitted.",
      inputSchema: {
        type: "object",
        properties: {
          page: { type: "integer" },
          marks: {
            type: "array",
            items: {
              type: "object",
              properties: { kind: { enum: ["underline", "circle", "tick", "cross", "correct", "comment", "score"] }, box, text: { type: "string" } },
              required: ["kind", "box"],
              additionalProperties: false,
            },
          },
        },
        required: ["page", "marks"],
        additionalProperties: false,
      },
      idempotent: true,
      async execute({ page: n, marks }: { page: number; marks: Mark[] }) {
        const page = pageOf(n)
        page.marks = marks
        const { canvas } = rendered(page)
        return image(`Page ${n}: ${marks.length} marks. Check that each sits on the writing it is about.`, options.previewGrid ? withGrid(canvas, FULL_PAGE) : canvas)
      },
    },
    {
      name: "finish",
      description: "Ends grading with the total marks and your assessment.",
      inputSchema: {
        type: "object",
        properties: { marks: { type: "number" }, summary: { type: "string" }, confidence: { type: "number" }, flags: { type: "array", items: { type: "string" } } },
        required: ["marks", "summary", "confidence", "flags"],
        additionalProperties: false,
      },
      idempotent: true,
      execute(input: SolverResult) {
        result = input
        // Let the tool call complete first, then the host may end the turn.
        if (input && onFinish) setTimeout(onFinish, 0)
        return "Recorded."
      },
    },
  ]

  return {
    tools,
    instructions: SOLVER_INSTRUCTIONS,

    /** The first prompt: the reference image, then every page with the grid. */
    async prompt(input: { reference: string; referenceMimeType: string; maxMarks: number; note?: string }) {
      const pageImages = await Promise.all(pages.map((p) => platform.encode(withGrid(upright(p), FULL_PAGE), "png")))
      return [
        {
          type: "text" as const,
          text: [
            `Maximum marks for this question: ${input.maxMarks}. The script has ${pages.length} page(s).`,
            `Image 1 is the question and sample answer; then pages 1 to ${pages.length}.`,
            ...(input.note ? [`The teacher reviewed an earlier attempt and says: "${input.note}". Take this into account.`] : []),
          ].join(" "),
        },
        { type: "image" as const, mimeType: input.referenceMimeType, data: input.reference },
        ...pageImages.map((data) => ({ type: "image" as const, mimeType: "image/png", data })),
      ]
    },

    /** The solver's `finish` call, or null if it never called it. */
    result: () => result,

    /** Every page rendered as it will be submitted (no grid), with what was snapped. */
    rendered: () => pages.map((page) => rendered(page)),

    /** Rotation and marks per page, for saving and later re-rendering. */
    pages: () => pages.map((p, i) => ({ page: i + 1, rotation: p.rotation, marks: p.marks })),
  }
}
