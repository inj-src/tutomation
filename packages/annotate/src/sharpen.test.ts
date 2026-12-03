import { expect, it } from "vitest"
import { sharpenPage } from "./sharpen"

it("darkens ink and brightens paper without changing alpha", () => {
  const values = [210, 210, 195, 80, 195, 210, 210]
  const data = new Uint8ClampedArray(values.flatMap((v, i) => [v, v, v, 245 + i]))
  sharpenPage({ width: values.length, height: 1, data })
  expect(data[0]).toBeGreaterThan(210)
  expect(data[12]).toBeLessThan(80)
  expect(data.filter((_, i) => i % 4 === 3)).toEqual(new Uint8ClampedArray([245, 246, 247, 248, 249, 250, 251]))
})
