import { afterEach, describe, expect, it, vi } from "vitest"

import { ModelLimitError } from "./model-limits"
import { solveThroughFailures } from "./solve-retry"

afterEach(() => vi.useRealTimers())

const batch = (stop = () => false) => ({ signal: new AbortController().signal, stopAsked: stop, waited: { ms: 0, times: 0, retries: 0 } })

describe("solveThroughFailures", () => {
  it("solves again after a model error, and carries on", async () => {
    vi.useFakeTimers()
    const solve = vi.fn().mockRejectedValueOnce(new Error("The solver stopped without finishing (error: ModelError).")).mockResolvedValue("solved")
    const b = batch()
    const done = solveThroughFailures(solve, b)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await done).toBe("solved")
    expect(solve).toHaveBeenCalledTimes(2)
    expect(b.waited.retries).toBe(1)
  })

  it("stops on a script that fails every time, with its error", async () => {
    vi.useFakeTimers()
    const solve = vi.fn().mockRejectedValue(new Error("bad reply"))
    const done = solveThroughFailures(solve, batch())
    const settled = expect(done).rejects.toThrow("bad reply")
    await vi.advanceTimersByTimeAsync(75_000)
    await settled
    expect(solve).toHaveBeenCalledTimes(3)
  })

  it("waits out the usage limit without counting it as a failure", async () => {
    vi.useFakeTimers()
    const solve = vi.fn().mockRejectedValueOnce(new ModelLimitError("limit", Date.now() + 60_000)).mockResolvedValue("solved")
    const b = batch()
    const done = solveThroughFailures(solve, b)
    await vi.advanceTimersByTimeAsync(91_000)
    expect(await done).toBe("solved")
    expect(b.waited).toMatchObject({ times: 1, retries: 0 })
  })

  it("does not retry when the job was aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const solve = vi.fn().mockRejectedValue(new Error("aborted"))
    await expect(solveThroughFailures(solve, { ...batch(), signal: controller.signal })).rejects.toThrow("aborted")
    expect(solve).toHaveBeenCalledTimes(1)
  })

  it("ends a wait early when the batch is asked to stop", async () => {
    vi.useFakeTimers()
    let stop = false
    const done = solveThroughFailures(vi.fn().mockRejectedValue(new Error("bad reply")), batch(() => stop))
    stop = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await done).toBe("stopped")
  })
})
