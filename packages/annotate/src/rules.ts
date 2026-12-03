/**
 * Udvash's marking rules for answers that earn nothing on sight, with the exact
 * comments the portal's teachers write. Shared by the solver's instructions and
 * by `finish`, which checks the comment word for word.
 */

/** In-branch scripts are written on paper and scanned (SAQ); online written scripts are phone photos the student uploads. */
export type ScriptFlow = "saq" | "online-written"
export type QuestionLanguage = "bangla" | "english"

/** Why a whole answer is struck through and given 00; also the `finish` flag that says so. */
export type Rejection = "wrong-question" | "not-handwritten" | "irrelevant"

/** The comment for each rejection. `wrong-question` depends on how the script was sent (and an in-branch one on its version); the others on the script's version (Bangla or English). */
export const REJECTION_COMMENTS = {
  "wrong-question": { saq: "প্রশ্নের ক্রমানুসারে উত্তর করবে", "saq-english": "Answer according to the question order.", "online-written": "প্রশ্ন অনুযায়ী উত্তরপত্র আপলোড করবে" },
  "not-handwritten": { bangla: "প্রশ্নের লিখিত উত্তরপত্র আপলোড করবে", english: "The answers should be handwritten." },
  irrelevant: { bangla: "অপ্রাসঙ্গিক", english: "Irrelevant" },
} as const

export const REJECTIONS = Object.keys(REJECTION_COMMENTS) as Rejection[]

/** The comment for a page that arrived as one flat colour (an upload fault), in every version. */
export const UPLOAD_ERROR_COMMENT = "Please Contact with-01313368707/01713236955"

/** Labels for what the script is, kept with the grade. None asks for a person: the grade stands on what the pages show. */
export const FLAGS = ["blank", "unreadable", ...REJECTIONS, "upload-error"] as const

/** The comments `finish` accepts for a rejection: one fixed text, or either version's when the flow is unknown. */
export function rejectionComments(rejection: Rejection, flow?: ScriptFlow): string[] {
  const texts: Record<string, string> = REJECTION_COMMENTS[rejection]
  if (rejection !== "wrong-question" || !flow) return Object.values(texts)
  return flow === "saq" ? [texts.saq!, texts["saq-english"]!] : [texts[flow]!]
}

/** Dashes the solver must not use (em, en, horizontal bar): each becomes a plain hyphen. */
export const plainDashes = (text: string) => text.replace(/\s*[\u2014\u2013\u2015]\s*/gu, " - ").replace(/\u2212/gu, "-")

/** Compares comments ignoring surrounding space and a closing full stop (। or .). */
export const sameComment = (a: string, b: string) => {
  const clean = (s: string) => s.trim().replace(/[।.]$/u, "").trim()
  return clean(a) === clean(b)
}
