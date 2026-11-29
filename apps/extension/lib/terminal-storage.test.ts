import { describe, expect, it, vi } from "vitest"

vi.mock("./codex-bridge", () => ({ DRIVER_MODEL: { id: "gpt-6.2-sol", effort: "low" } }))
const { readConfig, withDriverModel } = await import("./terminal-storage")

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (b: Uint8Array) => new TextDecoder().decode(b)

describe("resumed sessions", () => {
  it("show the pinned driver model, whatever model they were saved under", () => {
    const saved = bytes('{"meta":{"via":"gateway","model":"openai/gpt-6-luna"},"parts_json":"[]"}\n{"meta":{"model":"openai/gpt-6-luna"}}')
    expect(text(withDriverModel(saved))).toBe('{"meta":{"via":"gateway","model":"openai/gpt-6.2-sol"},"parts_json":"[]"}\n{"meta":{"model":"openai/gpt-6.2-sol"}}')
  })
  it("show the pinned model over another provider's model in the session's preferences", () => {
    const saved = bytes('{"preferences":{"model":"spacexai/grok-4.7","effort":"auto"},"turn":{"model":"openai/gpt-6-luna"}}')
    expect(text(withDriverModel(saved))).toBe('{"preferences":{"model":"openai/gpt-6.2-sol","effort":"auto"},"turn":{"model":"openai/gpt-6.2-sol"}}')
  })
  it("leave a session already on the pinned model untouched", () => {
    const saved = bytes('{"model":"openai/gpt-6.2-sol","text":"model: openai/gpt-6-luna in a message"}')
    expect(withDriverModel(saved)).toBe(saved)
  })
})

describe("fx settings", () => {
  it("read the pinned model over a model saved by an old /model pick", async () => {
    expect(await readConfig("model", async () => "openai/gpt-6-luna")).toBe("openai/gpt-6.2-sol")
  })
  it("read every other setting as saved", async () => {
    expect(await readConfig("theme", async () => "dark")).toBe("dark")
  })
})
