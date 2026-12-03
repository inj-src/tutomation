import { drawGrid, GRID_MARGIN } from "./grid"
import { answerBounds, inkMap, isSingleColour, overlapArea, type InkMap } from "./ink"
import { commentProblems, commentsTooLong } from "./comment-text"
import { REFERENCE_BOUNDARY, withReferenceFirst } from "./cache-key"
import { compactGradeSchema, decodeRows, stepCredit, MIN_SUMMARY_CONFIDENCE, type CompactGrade } from "./compact-grade"
import { drawMarks, extensionOf, placeMarks, type PlacedMark } from "./render"
import { FLAGS, plainDashes, REJECTIONS, rejectionComments, sameComment, UPLOAD_ERROR_COMMENT, type QuestionLanguage, type ScriptFlow } from "./rules"
import { sharpenPage } from "./sharpen"
import { solverInstructions } from "./solver-prompt"
import { toPx, type Ctx2D, type GridBox, type Mark, type Pixels } from "./types"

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
  getImageData(x: number, y: number, w: number, h: number): Pixels
  putImageData?(pixels: Pixels, x: number, y: number): void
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
  /**
   * Trim \`firstScale\` a little so each first-prompt page, with its grid margins, ends at a 32 px tile
   * edge: the model is billed per 32 px tile, and a page 4 px past an edge pays for a whole row of tiles.
   */
  alignTiles?: boolean
  compactGrade?: boolean
  /**
   * With \`compactGrade\`: one credit row per mark-distribution point, with a short reason, before the total,
   * which must be their sum. Off by default. On 2026-12-03, against the live grade on 73 held-out scans of one
   * question: 56 exact against the baseline's 60, no misses of a mark or more, output 195 tokens against 348.
   * Sending the annotation rows before a free total instead under-graded (49 exact, 5 misses, 20 under against 13).
   */
  compactSteps?: boolean
  palette?: boolean
  slimPrompt?: boolean
  referenceFirst?: boolean
  /** Apply an unsharp mask and luminance stretch to the initial model page only. */
  sharpen?: boolean
}

/**
 * On 30 scans of one question (2026-12-02), against the live grade: 2× unaligned 17 equal (mean 0.25 off),
 * 2× aligned 20 equal (0.20 off) with 90 fewer input tokens a page, and 1.5× aligned 19 equal (0.20 off)
 * with 750 fewer but more output, so no cheaper overall. 2× aligned is the default.
 */
export const DEFAULT_SOLVER_OPTIONS: SolverOptions = { snap: true, previewGrid: false, zoom: "on", firstScale: 2, alignTiles: true }

/** \`firstScale\` never makes a page's longer side more than this: a phone photo is already large. */
export const FIRST_MAX_PX = 1600

/** How much a page is enlarged in the first prompt: up to \`wanted\`, within FIRST_MAX_PX, never shrunk; with \`align\`, to whole tiles. */
export function firstScaleOf(page: Drawable, wanted = 1, align = false) {
  const scale = Math.max(1, Math.min(wanted, FIRST_MAX_PX / Math.max(page.width, page.height)))
  return align ? tileAlignedScale(page, scale) : scale
}

/** The image models bill a picture by 32 px tiles. */
export const TILE_PX = 32

/**
 * The largest scale at most \`scale\` at which the page plus its grid margins fills whole tiles in both
 * directions (800×398 at 2: 1652×848 is 52×27 tiles, 1.96 is 1620×832, 51×26). Never below 1.
 */
export function tileAlignedScale(page: Drawable, scale: number) {
  const fit = (side: number) => (Math.floor((side * scale + 2 * GRID_MARGIN) / TILE_PX) * TILE_PX - 2 * GRID_MARGIN) / side
  return Math.max(1, Math.min(scale, fit(page.width), fit(page.height)))
}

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
  /** The last render and what it was drawn from: \`annotate\` renders a page, and the submit needs the same page again. */
  drawn?: { marks: Mark[]; fixed: number; rotation: Rotation; result: { canvas: Canvas; placed: PlacedMark[] } }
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
  /**
   * The question and sample answer as Markdown (maths in LaTeX), read from the portal's page, in place of
   * its screenshot. It goes at the end of the instructions: the server reuses a cached prefix only up to the
   * end of a message, so in the first prompt it was never read from the cache (3,328 tokens, image or text).
   */
  questionText?: string
  flow?: ScriptFlow
  questionLanguage?: QuestionLanguage
  /** Historical literal comments, in the order of codes #1 through #8. */
  commentPalette?: readonly string[]
}) {
  const { platform, onFinish } = input
  const options = input.options ?? DEFAULT_SOLVER_OPTIONS
  const palette = options.palette ? input.commentPalette?.slice(0, 8) ?? [] : []
  const finalTool = options.compactGrade ? "grade" : "finish"
  const pages: Page[] = input.pages.map((image) => ({ image, rotation: 0, marks: [], fixed: [] }))
  const zoom = options.zoom !== "off" && (options.zoom !== "auto" || input.pages.some((p) => Math.max(p.width, p.height) > ZOOM_MIN_PX))
  let result: SolverResult | null = null
  let maxMarks: number | undefined
  let flow = input.flow
  /** Marks off the half-mark grid that \`finish\` has sent back once; the same marks again are taken as meant. */
  let oddMarksAsked: number | null = null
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
  function withGrid(source: Canvas, units: GridBox, scale = 1, sharpen = false) {
    const w = Math.round(source.width * scale)
    const h = Math.round(source.height * scale)
    const canvas = platform.createCanvas(w + GRID_MARGIN * 2, h + GRID_MARGIN * 2)
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = "white"
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(source, GRID_MARGIN, GRID_MARGIN, w, h)
    if (sharpen) {
      if (!ctx.putImageData) throw new Error("Sharpening needs a canvas with putImageData")
      const pixels = ctx.getImageData(GRID_MARGIN, GRID_MARGIN, w, h)
      sharpenPage(pixels)
      ctx.putImageData(pixels, GRID_MARGIN, GRID_MARGIN)
    }
    drawGrid(ctx, { x1: GRID_MARGIN, y1: GRID_MARGIN, x2: GRID_MARGIN + w, y2: GRID_MARGIN + h }, units)
    return canvas
  }

  /** The page with its marks, as submitted: taller than the scan when comments had to go in white space below it. */
  function rendered(page: Page): { canvas: Canvas; placed: PlacedMark[] } {
    const { drawn } = page
    if (drawn && drawn.marks === page.marks && drawn.fixed === page.fixed.length && drawn.rotation === page.rotation) return drawn.result
    const result = draw(page)
    page.drawn = { marks: page.marks, fixed: page.fixed.length, rotation: page.rotation, result }
    return result
  }

  function draw(page: Page): { canvas: Canvas; placed: PlacedMark[] } {
    const base = upright(page)
    const placed = placeMarks(base.getContext("2d"), inkOf(page), [...page.fixed, ...page.marks], { snap: options.snap })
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

  function validateAnnotations(n: number, marks: Mark[]): Mark[] | string {
    const retry = options.compactGrade ? "Call grade again with the corrected annotations." : `Call annotate for page ${n} again with all its marks.`
    // Hard rule: no em or en dashes in anything written on the page.
    const cleaned: Mark[] = []
    for (const mark of marks) {
      let text = mark.text
      if (text && mark.kind === "comment" && palette.length) {
        text = text.replace(/^[\t ]*#([1-8])[\t ]*$/gm, (line, code: string) => palette[Number(code) - 1] ?? line)
        if (/#\d+\b/u.test(text)) return `Error: unknown comment code or code mixed into a line. Use a listed code on its own line or literal text. ${retry}`
      }
      cleaned.push(text ? { ...mark, text: plainDashes(text) } : mark)
    }
    // Maths in a comment is LaTeX between $...$, typeset on the page; anything that cannot be typeset goes back.
    const broken = cleaned.filter((m) => m.kind === "comment" && m.text).map((m) => ({ text: m.text!, problems: commentProblems(m.text!) })).filter((c) => c.problems.length)
    if (broken.length) {
      const latexRetry = options.compactGrade ? `. ${retry}` : `, then call annotate for page ${n} again with all its marks.`
      return `Error: nothing was placed on page ${n}. ${broken.map((c) => `"${c.text}": ${c.problems.join("; ")}`).join(". ")}. Write maths in LaTeX between single dollar signs ($t_1 t_2 = \\frac{2u^2}{g}$) and words outside them${latexRetry}`
    }
    // A comment is a margin note: a worked solution written for the student goes back.
    // Comments on the same writing count as one, so a solution split over several comments goes back too.
    const long = sameWriting(cleaned.filter((m) => m.kind === "comment" && m.text)).flatMap((group) => {
      const why = commentsTooLong(group.map((m) => m.text!))
      return why ? [`${group.map((m) => `"${m.text}"`).join(" + ")} (${why})`] : []
    })
    if (long.length) {
      return `Error: nothing was placed on page ${n}. Too long: ${long.join(", ")}. Do not solve the question for the student: give only the one step they missed next and, if missing, the final result. ${retry}`
    }
    // A box off the grid would be drawn squeezed against the page edge, far from what it is about.
    const off = cleaned.filter((m) => offPage(m.box))
    if (off.length) {
      return `Error: nothing was placed on page ${n}. Off the page: ${off.map((m) => `${m.kind} at ${showBox(m.box)}`).join(", ")}. Page units run 0–100 both ways, as on the grid labels, never pixels. ${retry}`
    }
    return cleaned
  }

  function validateResult(input: SolverResult, pageMarks: Mark[][]) {
    if (maxMarks !== undefined && (input.marks < 0 || input.marks > maxMarks)) {
      return `Error: marks (${input.marks}) must be between 0 and ${maxMarks}. Fix and call ${finalTool} again.`
    }
    const offGrid = (n: number) => Math.abs(n * 2 - Math.round(n * 2)) > 1e-9
    if (offGrid(input.marks) && !(maxMarks !== undefined && offGrid(maxMarks)) && oddMarksAsked !== input.marks) {
      oddMarksAsked = input.marks
      return `Error: ${input.marks} is not a multiple of 0.5. Marks follow the units in the sample answer's mark distribution, usually 0.5 or 1; a slip costs 0.5 or the whole point, not 0.25. Fix the total${options.compactGrade ? "" : " and your score mark"}, then call ${finalTool} again. Only if the distribution itself gives a point 0.25, call ${finalTool} again with the same marks.`
    }
    const allFlat = flat().length === pages.length
    if (allFlat && input.marks !== 0) return `Error: every page is a single-colour upload fault, so marks must be 0. Call ${finalTool} again.`
    const totalMarksCount = pageMarks.reduce((n, marks) => n + marks.length, 0)
    if (totalMarksCount === 0 && !allFlat) {
      if (options.compactGrade) return `Error: grade needs at least one annotation row${input.flags.includes("blank") ? " with the key line(s) of the sample answer" : ""}.`
      return input.flags.includes("blank")
        ? `Error: a blank script still gets marked: ${BLANK_MARKS}. Call annotate for page 1, then finish again.`
        : "Error: no marks placed on any page. Annotate at least one page before calling finish."
    }
    const marks = pageMarks.flat()
    if (input.flags.includes("blank") && !allFlat) {
      const problems = [
        ...(input.marks !== 0 ? ["marks must be 0"] : []),
        ...(!marks.some((m) => m.kind === "score") ? ["write the score 00"] : []),
        ...(!marks.some((m) => m.kind === "comment") ? ["add one comment with the key line(s) of the sample answer"] : []),
      ]
      if (problems.length) return options.compactGrade
        ? `Error: a blank script: ${problems.join("; ")}. Correct the total and annotation, then call grade again.`
        : `Error: a blank script: ${problems.join("; ")} (${BLANK_MARKS}). Fix with annotate, then call finish again.`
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
      if (problems.length) return `Error: the "${rejection}" flag means: ${problems.join("; ")}. Fix and call ${finalTool} again.`
    }
    const scores = marks.filter((m) => m.kind === "score").map((m) => Number(m.text)).filter(Number.isFinite)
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
    const broken = pageMarks.flatMap((page, i) =>
      page.flatMap((m) => {
        const problems = m.kind === "comment" && m.text ? commentProblems(m.text) : []
        return problems.length ? [`page ${i + 1}: "${m.text}" (${problems.join("; ")})`] : []
      }),
    )
    if (broken.length) return `Error: these comments cannot be written: ${broken.join(", ")}. Fix them with annotate, then call finish again.`
  }

  function record(input: SolverResult) {
    input = { ...input, summary: plainDashes(input.summary) }
    result = flat().length && !input.flags.includes("upload-error") ? { ...input, flags: [...input.flags, "upload-error"] } : input
    // Let the tool call complete first, then the host may end the turn.
    if (onFinish) setTimeout(onFinish, 0)
    return "Recorded."
  }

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
              properties: { kind: { enum: ["underline", "circle", "tick", "correct", "strike", "comment", "score"] }, box, text: { type: "string" }, next: { type: "boolean" } },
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
        const cleaned = validateAnnotations(n, marks)
        if (typeof cleaned === "string") return cleaned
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
        const error = validateResult(input, pages.map((page) => page.marks))
        return error ?? record(input)
      },
    },
  ]

  const grade = {
    name: "grade",
    description: "Records the total and feedback in one call. The score is drawn automatically.",
    inputSchema: compactGradeSchema(pages.length === 1, options.compactSteps),
    idempotent: false,
    execute({ p, m, c, a, f = [], s = "" }: CompactGrade) {
      if (!Number.isFinite(m)) return "Error: m must be a finite total."
      if (options.compactSteps) {
        const credit = stepCredit(p)
        if (typeof credit === "string") return `Error: ${credit} Call grade again.`
        if (Math.abs(credit - m) > 0.01) return `Error: m (${m}) must equal the sum of the credit given in p (${credit}). Correct p or m and call grade again.`
      }
      if (typeof c !== "number" || !(c >= 0 && c <= 1)) return "Error: c must be a number from 0 to 1."
      if (!Array.isArray(f) || f.some((flag) => !FLAGS.some((allowed) => allowed === flag))) return "Error: f must contain only the listed flags."
      if (typeof s !== "string" || (c < MIN_SUMMARY_CONFIDENCE && !s.trim())) return `Error: provide a brief English summary in s when c is below ${MIN_SUMMARY_CONFIDENCE}.`
      const byPage = pages.length === 1 ? [a] : a
      if (!Array.isArray(byPage) || byPage.length !== pages.length) return "Error: a must give annotation rows for each script page in order."
      const pageMarks: Mark[][] = []
      for (const [i, rows] of byPage.entries()) {
        const decoded = decodeRows(rows)
        if (typeof decoded === "string") return `Error: page ${i + 1}. ${decoded}`
        if (decoded.length && pages[i]!.fixed.length) return `Error: leave the annotation array empty for upload-fault page ${i + 1}.`
        const checked = validateAnnotations(i + 1, decoded)
        if (typeof checked === "string") return checked
        pageMarks.push(checked)
      }
      const first = pages.findIndex((page) => !page.fixed.length)
      const hasFeedback = pageMarks.some((marks) => marks.length)
      if (f.includes("blank") && hasFeedback && (pageMarks.flat().length !== 1 || !pageMarks.flat().some((mark) => mark.kind === "comment"))) {
        return "Error: a blank script gets just one comment with the key line(s) of the sample answer."
      }
      if (first >= 0 && hasFeedback && !REJECTIONS.some((flag) => f.includes(flag))) {
        const ink = inkOf(pages[first]!)
        const bounds = f.includes("blank") ? undefined : answerBounds(ink, flow === "saq")
        const box = bounds
          ? { x1: 100 * bounds.x1 / ink.width, y1: 100 * bounds.y1 / ink.height, x2: 100 * bounds.x2 / ink.width, y2: 100 * bounds.y2 / ink.height }
          : { x1: 5, y1: 3, x2: 95, y2: 18 }
        pageMarks[first]!.push({ kind: "score", box, text: String(m) })
      }
      const candidate = { marks: m, confidence: c, flags: f, summary: s }
      const error = validateResult(candidate, pageMarks)
      if (error) return error
      pages.forEach((page, i) => { page.marks = pageMarks[i]! })
      return record(candidate)
    },
  }
  const availableTools = options.compactGrade ? [...tools.filter((tool) => tool.name !== "annotate" && tool.name !== "finish"), grade] : tools

  return {
    tools: zoom ? availableTools : availableTools.filter((tool) => tool.name !== "zoom"),
    instructions: solverInstructions({ zoom, questionText: input.questionText, compactGrade: options.compactGrade, compactSteps: options.compactSteps, singlePage: pages.length === 1, slimLanguage: options.slimPrompt && pages.length === 1 && input.flow === "saq" ? input.questionLanguage : undefined }),
    wrapFetch: (base: typeof fetch) => options.referenceFirst ? withReferenceFirst(base, input.questionText === undefined) : base,
    /** Whether the solver was offered `zoom`. */
    zoom,

    /** The first prompt: static per-question prefix (maxMarks + reference) first for prompt caching, then pages as JPEG. */
    /** \`reference\` (the screenshot, base64) is left out when the solver was given \`questionText\`. */
    async prompt(prompt: { reference?: string; referenceMimeType?: string; maxMarks: number; note?: string; flow?: ScriptFlow }) {
      const asText = input.questionText !== undefined
      if (!asText && !prompt.reference) throw new Error("The solver needs the question: its screenshot, or questionText.")
      maxMarks = prompt.maxMarks
      flow = prompt.flow ?? input.flow
      for (const page of pages) {
        const canvas = upright(page)
        if (!isSingleColour(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height))) continue
        page.fixed = [{ kind: "comment", box: { x1: 10, y1: 40, x2: 90, y2: 60 }, text: UPLOAD_ERROR_COMMENT }]
      }
      // Nothing to grade at all: the score goes on the first page too.
      if (flat().length === pages.length) pages[0]!.fixed.push({ kind: "score", box: { x1: 10, y1: 10, x2: 90, y2: 30 }, text: "0" })
      const pageImages = await Promise.all(pages.map((p) => platform.encode(withGrid(upright(p), FULL_PAGE, firstScaleOf(p.image, options.firstScale, options.alignTiles), options.sharpen), "jpeg", MODEL_JPEG_QUALITY)))
      const referenceText = [
        `Maximum marks for this question: ${prompt.maxMarks}.${asText ? "" : " Image 1 is the question and sample answer."}`,
        ...(palette.length ? [`Comment palette. Use a listed code as the entire comment only when it matches the correction exactly. Otherwise write literal text.\n${palette.map((text, i) => `#${i + 1} ${JSON.stringify(text)}`).join("\n")}`] : []),
        ...(options.referenceFirst ? [REFERENCE_BOUNDARY] : []),
      ].join("\n")
      const reference = asText
        ? [{ type: "text" as const, text: referenceText }]
        : [
            { type: "text" as const, text: referenceText },
            { type: "image" as const, mimeType: prompt.referenceMimeType ?? "image/png", data: prompt.reference! },
          ]
      const first = asText ? 1 : 2
      return [
        ...reference,
        {
          type: "text" as const,
          text: [
            `The script has ${pages.length} page(s): pages 1 to ${pages.length} follow as images ${first} to ${pages.length + first - 1}.`,
            ...(flow === "saq" ? ["It is an in-branch script: written on paper and scanned."] : []),
            ...(flow === "online-written" ? ["It is an online written script: photos the student took on a phone and uploaded."] : []),
            ...(flat().length
              ? [`Page(s) ${flat().join(", ")} arrived as one flat colour (an upload fault); they are already marked for the teacher, so do not annotate them${flat().length === pages.length ? `. Nothing else can be graded: call ${finalTool} with ${options.compactGrade ? "m 0 and empty annotation rows" : "marks 0"}` : ""}.`]
              : []),
            ...(prompt.note ? [`The teacher reviewed an earlier attempt and says: "${prompt.note}". Take this into account.`] : []),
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
