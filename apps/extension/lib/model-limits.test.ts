import { describe, expect, it } from "vitest"

import { serverRefusal } from "./model-limits"

/** The reply a solve got on 2 December: a failed response inside a stream libfx then aborted. */
const overloaded = {
  readError: "This operation was aborted",
  reply: {
    status: "failed",
    output: [],
    error: {
      type: "service_unavailable_error",
      code: "server_is_overloaded",
      message: "Our servers are currently overloaded. Please try again later.",
      headers: { "retry-after": "336", "retry-after-ms": "336000" },
    },
  },
}

describe("serverRefusal", () => {
  it("reads overloaded servers from the trace, with the wait they asked for", () => {
    const before = Date.now()
    const refusal = serverRefusal({ exchanges: [{ response: { models: [] } }, { response: overloaded }] })
    expect(refusal).toMatchObject({ reason: "overloaded", message: expect.stringContaining("server_is_overloaded") })
    expect(refusal!.resetAt! - before).toBeGreaterThanOrEqual(336_000)
    expect(refusal!.resetAt! - before).toBeLessThan(337_000)
  })

  it("leaves any other failure to the retries", () => {
    expect(serverRefusal({ exchanges: [{ response: { reply: { status: "failed", error: { type: "invalid_request_error", code: "context_length_exceeded" } } } }] })).toBeNull()
    expect(serverRefusal({ exchanges: [{ response: { id: "r", output: [] } }] })).toBeNull()
  })

  it("reads a stream that completed with a failure, and waits five minutes when no time was given", () => {
    const refusal = serverRefusal({ exchanges: [{ response: { status: "failed", error: { code: "server_is_overloaded" } } }] })
    expect(refusal!.resetAt! - Date.now()).toBeGreaterThan(299_000)
  })
})
