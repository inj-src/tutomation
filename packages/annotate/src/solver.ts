import { drawGrid, GRID_MARGIN } from "./grid"
import { inkMap, isSingleColour, overlapArea, type InkMap } from "./ink"
import { commentProblems, commentTooLong } from "./comment-text"
import { drawMarks, extensionOf, inkScale, placeMarks, RED_RGB, type PlacedMark } from "./render"
import { FLAGS, plainDashes, REJECTIONS, rejectionComments, sameComment, UPLOAD_ERROR_COMMENT, type ScriptFlow } from "./rules"
import { solverInstructions } from "./solver-prompt"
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
  putImageData(data: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number): void
}

export interface Platform {
  createCanvas(width: number, height: number): Canvas
  /** Base64 of the canvas as PNG or JPEG (quality 0–1 for JPEG, defaults to 0.92). */
  encode(canvas: Canvas, format: "png" | "jpeg", quality?: number): Promise<string>
}

/** Images sent to the model use JPEG (5–6× smaller than lossless PNG, preventing libfx image eviction). */
const MODEL_JPEG_QUALITY = 0.82

export interface SolverOptions {
  /** Tighten marks to the student's ink. */
  snap: boolean
  /** Show the grid on the pages `annotate` returns (otherwise they show exactly what is submitted). */
  previewGrid: boolean
  /**
   * Offer the `zoom` tool (default "on"). "auto" offers it only when a page is larger than ZOOM_MIN_PX: a
   * short-answer scan (800×398) is already shown at full size, so a zoom only enlarges the same pixels.
   * On 30 such scans, leaving it out saved ~2 s and ~2k input tokens a script, but the marks drifted
   * (mean 0.18 from the teacher-seen grade against 0.08 with zoom, and twice by 1–2 marks), so it stays on.
   */
  zoom?: "auto" | "on" | "off"
  /**
   * Enlarge the pages in the first prompt up to this factor (default 2), so small writing reads without a
   * zoom round trip; a page is never made longer than FIRST_MAX_PX. On 30 scans (800×398), two runs each:
   * zoom calls fell from 25 to 9 in 60 solves and a solve from 12.0 s to 10.5 s, with marks as close to
   * the live grade as two runs of the 1× prompt are to each other.
   */
  firstScale?: number
}

export const DEFAULT_SOLVER_OPTIONS: SolverOptions = { snap: true, previewGrid: false, zoom: "on", firstScale: 2 }

/** \`firstScale\` never makes a page's longer side more than this: a phone photo is already large. */
export const FIRST_MAX_PX = 1600

/** How much a page is enlarged in the first prompt: up to \`wanted\`, within FIRST_MAX_PX, never shrunk. */
export const firstScaleOf = (page: Drawable, wanted = 1) => Math.max(1, Math.min(wanted, FIRST_MAX_PX / Math.max(page.width, page.height)))

/** With `zoom: "auto"`, pages whose longer side is at most this are not zoomed. */
export const ZOOM_MIN_PX = 1000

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
}

/** A tool result with images, in libfx's shape (`libfx.tool-result`). */
interface ImageResult {
  type: "libfx.tool-result"
  text: string
  images: { type: "image"; mimeType: string; data: string }[]
}

const FULL_PAGE: GridBox = { x1: 0, y1: 0, x2: 100, y2: 100 }

/** A box with a corner off the page: the grid runs 0–100 both ways (a model once wrote x 261–275, which drew a stray oval at the page edge). */
const offPage = (b: GridBox) => [b.x1, b.y1, b.x2, b.y2].some((v) => !(v >= 0 && v <= 100))
const showBox = (b: GridBox) => `x ${b.x1}–${b.x2}, y ${b.y1}–${b.y2}`

/**
 * A figure copied from the sample answer is drawn this big: its longer side 1.6× its size on the
 * portal's page (a 100-px orbital about as tall as four lines of writing), within these bounds, on an
 * 800-px-wide page.
 */
const FIGURE_SCALE = 1.6
const FIGURE_MIN = 110
const FIGURE_MAX = 260
/** Darker than this (0–255) is the figure's ink; the sample answer's pale green and white paper drop out. */
const FIGURE_PAPER = 200
const FIGURE_INK = 80
/** A row or column this close to the crop's edge (share of its size), inked across most of it, is the frame round the figure. */
const FIGURE_FRAME_BAND = 0.3

const box = {
  type: "object",
  properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" } },
  required: ["x1", "y1", "x2", "y2"],
  additionalProperties: false,
}

/** An image in the question and sample answer, and where it is shown on the reference screenshot. */
export interface ReferenceFigure {
  image: Drawable
  /** In the reference image's pixels. */
  rect: { x: number; y: number; width: number; height: number }
}

/** A figure's label on image 1, drawn at its top-left corner. */
const FIGURE_TAG = "rgb(0, 110, 220)"

export function createSolver(input: {
  platform: Platform
  pages: Drawable[]
  options?: SolverOptions
  /** The question and sample answer, decoded: its figures are labelled F1, F2, ... on it for the solver. */
  reference?: Drawable
  /**
   * The images in the question and sample answer, as the portal's page has them, and where each sits on
   * `reference` (its pixels). The solver can copy one onto the page. Without them there are no figures.
   */
  figures?: ReferenceFigure[]
  /** Called once `finish` has recorded the result, so the host can end the turn without a closing message. */
  onFinish?: () => void
}) {
  const { platform, onFinish } = input
  const options = input.options ?? DEFAULT_SOLVER_OPTIONS
  const pages: Page[] = input.pages.map((image) => ({ image, rotation: 0, marks: [], fixed: [] }))
  const zoom = options.zoom !== "off" && (options.zoom !== "auto" || input.pages.some((p) => Math.max(p.width, p.height) > ZOOM_MIN_PX))
  let result: SolverResult | null = null
  let maxMarks: number | undefined
  let flow: ScriptFlow | undefined
  /** Marks off the half-mark grid that \`finish\` has sent back once; the same marks again are taken as meant. */
  let oddMarksAsked: number | null = null
  const reference = input.reference
  const sources = reference ? (input.figures ?? []) : []
  const figures = new Map<string, Canvas>()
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

  /**
   * A figure mark's drawing in red pen, sized for `page`: the sample answer's own image, scaled to about
   * the size it is shown at there, with its paper made clear and its ink turned red, so it reads as the
   * teacher's drawing, not a pasted picture.
   */
  function figureFor(mark: Mark, page: Drawable): Canvas | undefined {
    const source = mark.figure === undefined ? undefined : sources[mark.figure - 1]
    if (!source) return undefined
    const k = inkScale(page.width, page.height)
    // Sized by how big it is shown in the sample answer (CSS pixels), not by the file's own resolution.
    const shown = Math.max(source.rect.width, source.rect.height, 1)
    const scale = Math.min(FIGURE_MAX * k, Math.max(FIGURE_MIN * k, shown * FIGURE_SCALE * k)) / shown
    const w = Math.max(1, Math.round(source.rect.width * scale))
    const h = Math.max(1, Math.round(source.rect.height * scale))
    const key = `${mark.figure}@${w}x${h}`
    let canvas = figures.get(key)
    if (!canvas) {
      canvas = platform.createCanvas(w, h)
      const ctx = canvas.getContext("2d")
      ctx.drawImage(source.image, 0, 0, source.image.width, source.image.height, 0, 0, w, h)
      const pixels = ctx.getImageData(0, 0, w, h)
      const d = pixels.data
      for (let i = 0; i < d.length; i += 4) {
        // A transparent pixel is paper too (a PNG drawn on no background).
        const lum = d[i + 3]! < 128 ? 255 : 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!
        const alpha = Math.max(0, Math.min(1, (FIGURE_PAPER - lum) / (FIGURE_PAPER - FIGURE_INK)))
        ;[d[i], d[i + 1], d[i + 2], d[i + 3]] = [RED_RGB[0], RED_RGB[1], RED_RGB[2], Math.round(alpha * 255)]
      }
      ctx.putImageData(pixels, 0, 0)
      canvas = insideFrame(canvas, d, w, h)
      figures.set(key, canvas)
    }
    return canvas
  }

  /** The reference with each figure's number (F1, F2, ...) in a small tag at its top-left corner, outlined. */
  function labelled(image: Drawable) {
    const canvas = platform.createCanvas(image.width, image.height)
    const ctx = canvas.getContext("2d")
    ctx.drawImage(image, 0, 0)
    ctx.save()
    ctx.lineWidth = 1.5
    ctx.font = "bold 12px sans-serif"
    ctx.textBaseline = "middle"
    ctx.textAlign = "left"
    sources.forEach(({ rect }, i) => {
      const tag = `F${i + 1}`
      const tw = ctx.measureText(tag).width + 6
      ctx.strokeStyle = FIGURE_TAG
      ctx.beginPath()
      ctx.moveTo(rect.x, rect.y)
      ctx.lineTo(rect.x + rect.width, rect.y)
      ctx.lineTo(rect.x + rect.width, rect.y + rect.height)
      ctx.lineTo(rect.x, rect.y + rect.height)
      ctx.closePath()
      ctx.stroke()
      ctx.fillStyle = FIGURE_TAG
      ctx.fillRect(rect.x, rect.y, tw, 16)
      ctx.fillStyle = "white"
      ctx.fillText(tag, rect.x + 3, rect.y + 8)
    })
    ctx.restore()
    return canvas
  }

  /**
   * Some sample-answer images draw a thin frame round the figure. A line across most of the image near an
   * edge is that frame, not the drawing: keep only what is inside it. `d` is the crop's RGBA, red with the paper clear.
   */
  function insideFrame(canvas: Canvas, d: Uint8ClampedArray, w: number, h: number): Canvas {
    const inked = (x: number, y: number) => d[(y * w + x) * 4 + 3]! > 20
    const rowLine = (y: number) => {
      let n = 0
      for (let x = 0; x < w; x++) if (inked(x, y)) n++
      return n > w * 0.6
    }
    const colLine = (x: number) => {
      let n = 0
      for (let y = 0; y < h; y++) if (inked(x, y)) n++
      return n > h * 0.6
    }
    let [x1, y1, x2, y2] = [0, 0, w, h]
    for (let y = 0; y < h * FIGURE_FRAME_BAND; y++) if (rowLine(y)) y1 = y + 1
    for (let y = h - 1; y >= h * (1 - FIGURE_FRAME_BAND); y--) if (rowLine(y)) y2 = y
    for (let x = 0; x < w * FIGURE_FRAME_BAND; x++) if (colLine(x)) x1 = x + 1
    for (let x = w - 1; x >= w * (1 - FIGURE_FRAME_BAND); x--) if (colLine(x)) x2 = x
    // A frame line is a pixel or two thick: step a little further in so none of it shows.
    const inset = Math.max(1, Math.round(Math.min(w, h) * 0.01))
    if (x1) x1 += inset
    if (y1) y1 += inset
    if (x2 < w) x2 -= inset
    if (y2 < h) y2 -= inset
    if ((x1 === 0 && y1 === 0 && x2 === w && y2 === h) || x2 - x1 < w * 0.3 || y2 - y1 < h * 0.3) return canvas
    const inner = platform.createCanvas(x2 - x1, y2 - y1)
    inner.getContext("2d").drawImage(canvas, x1, y1, x2 - x1, y2 - y1, 0, 0, x2 - x1, y2 - y1)
    return inner
  }

  /** The page with its marks, as submitted: taller than the scan when comments had to go in white space below it. */
  function rendered(page: Page): { canvas: Canvas; placed: PlacedMark[] } {
    const base = upright(page)
    const placed = placeMarks(base.getContext("2d"), inkOf(page), [...page.fixed, ...page.marks], { snap: options.snap, figure: (mark) => figureFor(mark, base) })
    const extra = extensionOf(placed, base.height)
    let canvas = base
    if (extra) {
      canvas = platform.createCanvas(base.width, base.height + extra)
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "white"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(base, 0, 0)
    }
    drawMarks(canvas.getContext("2d"), placed, base)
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
        if (offPage(units)) return `Error: ${showBox(units)} is off the page. Page units run 0–100 both ways, as on the grid.`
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
              properties: {
                kind: { enum: ["underline", "circle", "tick", "correct", "strike", "comment", "score", "figure"] },
                box,
                text: { type: "string" },
                next: { type: "boolean" },
                ...(sources.length ? { figure: { type: "integer" } } : {}),
              },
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
        const cleaned = marks.map((m) => (m.text ? { ...m, text: plainDashes(m.text) } : m))
        // Maths in a comment is LaTeX between $...$, typeset on the page; anything that cannot be typeset goes back.
        const broken = cleaned.filter((m) => m.kind === "comment" && m.text).map((m) => ({ text: m.text!, problems: commentProblems(m.text!) })).filter((c) => c.problems.length)
        if (broken.length) {
          return `Error: nothing was placed on page ${n}. ${broken.map((c) => `"${c.text}": ${c.problems.join("; ")}`).join(". ")}. Write maths in LaTeX between single dollar signs ($t_1 t_2 = \\frac{2u^2}{g}$) and words outside them, then call annotate for page ${n} again with all its marks.`
        }
        // A comment is a margin note: a worked solution written for the student goes back.
        // Comments on the same writing count as one, so a solution split over several comments goes back too.
        const long = sameWriting(cleaned.filter((m) => m.kind === "comment" && m.text)).flatMap((group) => {
          const text = group.map((m) => m.text!).join("\n")
          const why = commentTooLong(text)
          return why ? [`${group.map((m) => `"${m.text}"`).join(" + ")} (${why}${group.length > 1 ? ", counting comments on the same writing as one" : ""})`] : []
        })
        if (long.length) {
          return `Error: nothing was placed on page ${n}. Too long: ${long.join(", ")}. Do not solve the question for the student: give only the one step they missed next and, if missing, the final result. Call annotate for page ${n} again with all its marks.`
        }
        // A box off the grid would be drawn squeezed against the page edge, far from what it is about.
        const off = cleaned.filter((m) => offPage(m.box))
        if (off.length) {
          return `Error: nothing was placed on page ${n}. Off the page: ${off.map((m) => `${m.kind} at ${showBox(m.box)}`).join(", ")}. Page units run 0–100 both ways, as on the grid labels, never pixels. Call annotate for page ${n} again with all its marks.`
        }
        const unsourced = cleaned.filter((m) => m.kind === "figure" && !figureFor(m, page.image))
        if (unsourced.length) {
          return sources.length
            ? `Error: nothing was placed on page ${n}. A figure needs \`figure\`: the number of an image on image 1, ${sources.map((_, i) => `F${i + 1}`).join(", ")} (give 2 for F2). Call annotate for page ${n} again with all its marks.`
            : `Error: nothing was placed on page ${n}. The sample answer has no images to copy: describe the drawing in a comment instead. Call annotate for page ${n} again with all its marks.`
        }
        page.marks = cleaned
        const { canvas, placed } = rendered(page)
        const snappable = placed.filter((p) => ["underline", "circle", "tick", "cross"].includes(p.mark.kind))
        const snapped = snappable.filter((p) => p.snapped).length
        const below = placed.filter((p) => p.extended).length
        const note = [
          `Page ${n}: ${marks.length} marks placed`,
          ...(snappable.length ? [`(${snapped}/${snappable.length} snapped to ink)`] : []),
          ...(below ? [`; ${below} comment(s) had no blank paper beside their writing, so they are written in white space added below the page, under their writing`] : []),
        ].join(" ")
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
        const offGrid = (n: number) => Math.abs(n * 2 - Math.round(n * 2)) > 1e-9
        if (offGrid(input.marks) && !(maxMarks !== undefined && offGrid(maxMarks)) && oddMarksAsked !== input.marks) {
          oddMarksAsked = input.marks
          return `Error: ${input.marks} is not a multiple of 0.5. Marks follow the units in the sample answer's mark distribution, usually 0.5 or 1; a slip costs 0.5 or the whole point, not 0.25. Fix the total and your score mark, then call finish again. Only if the distribution itself gives a point 0.25, call finish again with the same marks.`
        }
        const allFlat = flat().length === pages.length
        if (allFlat && input.marks !== 0) return "Error: every page is a single-colour upload fault, so marks must be 0. Call finish again."
        const totalMarksCount = pages.reduce((n, p) => n + p.marks.length, 0)
        if (totalMarksCount === 0 && !allFlat) {
          return input.flags.includes("blank")
            ? `Error: a blank script still gets marked: ${BLANK_MARKS}. Call annotate for page 1, then finish again.`
            : "Error: no marks placed on any page. Annotate at least one page before calling finish."
        }
        const marks = pages.flatMap((p) => p.marks)
        if (input.flags.includes("blank") && !allFlat) {
          const problems = [
            ...(input.marks !== 0 ? ["marks must be 0"] : []),
            ...(!marks.some((m) => m.kind === "score") ? ["write the score 00"] : []),
            ...(!marks.some((m) => m.kind === "comment") ? ["add one comment with the key line(s) of the sample answer"] : []),
          ]
          if (problems.length) return `Error: a blank script: ${problems.join("; ")} (${BLANK_MARKS}). Fix with annotate, then call finish again.`
        }
        const rejected = REJECTIONS.filter((r) => input.flags.includes(r))
        if (marks.some((m) => m.kind === "strike") && !rejected.length) {
          return `Error: a strike is only for an answer rejected outright; add its flag (${REJECTIONS.join(", ")}) or underline and circle what is wrong instead.`
        }
        for (const rejection of rejected) {
          const texts = rejectionComments(rejection, flow)
          const problems = [
            ...(input.marks !== 0 ? ["marks must be 0"] : []),
            ...(!marks.some((m) => m.kind === "strike") ? ["strike the answer through with a `strike` mark"] : []),
            // The 0 goes in with the grade; the page carries only the strike and the comment.
            ...(marks.some((m) => m.kind === "score") ? ["remove the score mark: a rejected answer gets no score on the page, its 0 is entered when the grade is submitted"] : []),
            ...(!marks.some((m) => m.kind === "comment" && texts.some((t) => sameComment(m.text ?? "", t)))
              ? [`add the comment ${texts.map((t) => `"${t}"`).join(" or ")}, word for word`]
              : []),
          ]
          if (problems.length) return `Error: the "${rejection}" flag means: ${problems.join("; ")}. Fix and call finish again.`
        }
        const scores = pages.flatMap((p) => p.marks.filter((m) => m.kind === "score").map((m) => Number(m.text))).filter(Number.isFinite)
        // Udvash's teachers write one total per answer, never a score per part.
        if (scores.length > 1) {
          return `Error: there are ${scores.length} score marks (${scores.join(", ")}); a script gets exactly one, the total for the whole answer. Remove the others (call annotate again for those pages) and put one score of ${input.marks} on the answer, then call finish again.`
        }
        if (scores.length > 0) {
          const sum = +scores.reduce((a, b) => a + b, 0).toFixed(2)
          if (Math.abs(sum - input.marks) > 0.01) {
            return `Error: your score marks on the pages (${scores.join(" + ")} = ${sum}) do not match finish.marks (${input.marks}). Fix the score marks or total and call finish again.`
          }
        }
        // The last gate: a comment that cannot be typeset never reaches the submitted page.
        const broken = pages.flatMap((p, i) =>
          p.marks.flatMap((m) => {
            const problems = m.kind === "comment" && m.text ? commentProblems(m.text) : []
            return problems.length ? [`page ${i + 1}: "${m.text}" (${problems.join("; ")})`] : []
          }),
        )
        if (broken.length) return `Error: these comments cannot be written: ${broken.join(", ")}. Fix them with annotate, then call finish again.`
        input = { ...input, summary: plainDashes(input.summary) }
        result = flat().length && !input.flags.includes("upload-error") ? { ...input, flags: [...input.flags, "upload-error"] } : input
        // Let the tool call complete first, then the host may end the turn.
        if (input && onFinish) setTimeout(onFinish, 0)
        return "Recorded."
      },
    },
  ]

  return {
    tools: zoom ? tools : tools.filter((tool) => tool.name !== "zoom"),
    instructions: solverInstructions({ zoom, figures: sources.length > 0 }),
    /** Whether the solver was offered `zoom`. */
    zoom,

    /** The first prompt: static per-question prefix (maxMarks + reference) first for prompt caching, then pages as JPEG. */
    async prompt(input: {
      reference: string
      referenceMimeType: string
      maxMarks: number
      note?: string
      flow?: ScriptFlow
    }) {
      maxMarks = input.maxMarks
      flow = input.flow
      for (const page of pages) {
        const canvas = upright(page)
        if (!isSingleColour(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height))) continue
        page.fixed = [{ kind: "comment", box: { x1: 10, y1: 40, x2: 90, y2: 60 }, text: UPLOAD_ERROR_COMMENT }]
      }
      // Nothing to grade at all: the score goes on the first page too.
      if (flat().length === pages.length) pages[0]!.fixed.push({ kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 30 }, text: "0" })
      const pageImages = await Promise.all(pages.map((p) => platform.encode(withGrid(upright(p), FULL_PAGE, firstScaleOf(p.image, options.firstScale)), "jpeg", MODEL_JPEG_QUALITY)))
      // The same bytes for every script of a question, so the prompt cache still covers it.
      const referenceShown = reference && sources.length
        ? { mimeType: "image/png", data: await platform.encode(labelled(reference), "png") }
        : { mimeType: input.referenceMimeType, data: input.reference }
      return [
        {
          type: "text" as const,
          text: `Maximum marks for this question: ${input.maxMarks}. Image 1 is the question and sample answer${sources.length ? `; its images are labelled ${sources.map((_, i) => `F${i + 1}`).join(", ")} for copying with a figure mark` : ""}.`,
        },
        { type: "image" as const, ...referenceShown },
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

/**
 * Groups comments whose boxes are nearly the same (their overlap is at least 60% of their union): they are
 * about the same writing. A small circled word inside a line's box is a different point and stays apart.
 */
function sameWriting(comments: Mark[]): Mark[][] {
  const groups: Mark[][] = []
  const area = (b: GridBox) => Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1)
  const same = (a: Mark, b: Mark) => {
    const both = overlapArea(a.box, [b.box])
    return both >= 0.6 * (area(a.box) + area(b.box) - both)
  }
  for (const c of comments) {
    const joined = groups.filter((g) => g.some((m) => same(m, c)))
    const merged = [...joined.flat(), c]
    for (const g of joined) groups.splice(groups.indexOf(g), 1)
    groups.push(merged)
  }
  return groups
}

/** How a script with nothing written is marked; the same words as the solver's instructions. */
const BLANK_MARKS = "a score of 00 and one comment with the key line(s) of the sample answer, no other marks"
