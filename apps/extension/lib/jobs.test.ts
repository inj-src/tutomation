import { afterEach, describe, expect, it, vi } from "vitest"

import { cancelJobs, outlast, setCommandDeadline } from "./jobs"

afterEach(() => {
  cancelJobs()
  vi.useRealTimers()
})

describe("outlast", () => {
  it("answers 'still running' before the deadline, then re-attaches to the same job", async () => {
    vi.useFakeTimers()
    let release!: (value: string) => void
    const start = vi.fn(() => new Promise<string>((resolve) => (release = resolve)))

    setCommandDeadline(30_000)
    const first = outlast("solve:1", start, () => "still")
    await vi.advanceTimersByTimeAsync(27_000) // 30 s deadline minus the 3 s margin
    expect(await first).toBe("still")

    setCommandDeadline(30_000)
    const second = outlast("solve:1", start, () => "still")
    release("graded")
    expect(await second).toBe("graded")
    expect(start).toHaveBeenCalledTimes(1) // never started twice
  })

  it("waits for the result when there is no deadline", async () => {
    vi.useFakeTimers()
    setCommandDeadline(undefined)
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve("graded"), 120_000))
    const result = outlast("solve:2", () => slow, () => "still")
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).toBe("graded")
  })

  it("reports a failure once and then starts afresh", async () => {
    setCommandDeadline(undefined)
    const start = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("graded")
    await expect(outlast("solve:3", start, () => "still")).rejects.toThrow("boom")
    expect(await outlast("solve:3", start, () => "still")).toBe("graded")
    expect(start).toHaveBeenCalledTimes(2)
  })

  it("cancelJobs aborts a running job", async () => {
    vi.useFakeTimers()
    setCommandDeadline(5_000)
    let signal!: AbortSignal
    const pending = outlast("submit:1", (s) => ((signal = s), new Promise<string>(() => {})), () => "waiting")
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await pending).toBe("waiting")
    cancelJobs()
    expect(signal.aborted).toBe(true)
  })

  it("hands a result that arrives after 'still running' to onLate, once", async () => {
    vi.useFakeTimers()
    setCommandDeadline(30_000)
    let finish!: (value: string) => void
    const onLate = vi.fn()
    const answer = outlast("solve:late", () => new Promise<string>((resolve) => (finish = resolve)), () => "still", onLate)
    await vi.advanceTimersByTimeAsync(27_000)
    expect(await answer).toBe("still")
    finish("graded")
    await vi.advanceTimersByTimeAsync(0)
    expect(onLate).toHaveBeenCalledTimes(1)
    expect(onLate).toHaveBeenCalledWith({ result: "graded" })
  })

  it("does not call onLate when the driver re-attached and got the result itself", async () => {
    vi.useFakeTimers()
    setCommandDeadline(30_000)
    let finish!: (value: string) => void
    const onLate = vi.fn()
    const start = () => new Promise<string>((resolve) => (finish = resolve))
    const first = outlast("solve:poll", start, () => "still", onLate)
    await vi.advanceTimersByTimeAsync(27_000)
    expect(await first).toBe("still")
    setCommandDeadline(30_000)
    const second = outlast("solve:poll", start, () => "still", onLate)
    finish("graded")
    expect(await second).toBe("graded")
    await vi.advanceTimersByTimeAsync(0)
    expect(onLate).not.toHaveBeenCalled()
  })

  it("does not call onLate for a job cancelled by cancelJobs", async () => {
    vi.useFakeTimers()
    setCommandDeadline(5_000)
    const onLate = vi.fn()
    const answer = outlast("submit:cancel", (signal) => new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")))), () => "waiting", onLate)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await answer).toBe("waiting")
    cancelJobs()
    await vi.advanceTimersByTimeAsync(0)
    expect(onLate).not.toHaveBeenCalled()
  })

  it("cancelJobs keeps the job it is told to keep", async () => {
    setCommandDeadline(undefined)
    let aborted: AbortSignal | undefined
    let keptSignal: AbortSignal | undefined
    void outlast("solve:4", (signal) => ((aborted = signal), new Promise(() => {})), () => "still").catch(() => {})
    void outlast("batch", (signal) => ((keptSignal = signal), new Promise(() => {})), () => "still").catch(() => {})
    cancelJobs("batch")
    expect(aborted?.aborted).toBe(true)
    expect(keptSignal?.aborted).toBe(false)
  })
})

