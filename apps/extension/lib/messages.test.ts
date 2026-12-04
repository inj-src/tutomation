import { describe, expect, it } from "vitest"

import { listRefusal } from "./messages"

describe("listRefusal", () => {
  const list = "/Teacher/SaqEvaluation/NewScriptEvaluationDetails?examId=1&courseId=2"

  it("is null when the list itself came back", () => {
    expect(listRefusal(list, "https://teacher.example/Teacher/SaqEvaluation/NewScriptEvaluationDetails?examId=1&courseId=2", [])).toBeNull()
  })

  it("gives the portal's alert when it sent the list back to its index", () => {
    const said = listRefusal(list, "https://teacher.example/Teacher/ScriptEvaluation", ["", "  ×  Error! Please complete your students review request. "])
    expect(said).toBe(`The portal will not list this category's questions: "Please complete your students review request." The teacher must deal with that in the portal first.`)
  })

  it("names where it went when the page gave no reason", () => {
    expect(listRefusal(list, "https://teacher.example/Teacher/ScriptEvaluation", [])).toMatch(/sent the request to \/Teacher\/ScriptEvaluation instead/)
  })
})
