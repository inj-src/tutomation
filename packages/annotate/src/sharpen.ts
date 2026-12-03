import type { Pixels } from "./types"

/** Stretch luminance and apply an unsharp mask before the coordinate labels are drawn. */
export function sharpenPage({ width, height, data }: Pixels) {
  const luminance = new Uint8Array(width * height)
  const histogram = new Uint32Array(256)
  for (let i = 0; i < luminance.length; i++) {
    const j = i * 4
    const value = Math.round(0.299 * data[j]! + 0.587 * data[j + 1]! + 0.114 * data[j + 2]!)
    luminance[i] = value
    histogram[value] = histogram[value]! + 1
  }
  const percentile = (fraction: number) => {
    let remaining = luminance.length * fraction
    for (let value = 0; value < histogram.length; value++) {
      remaining -= histogram[value]!
      if (remaining <= 0) return value
    }
    return 255
  }
  // Cap the stretch on pale or near-uniform pages to avoid amplifying noise.
  const white = percentile(0.95)
  const black = Math.min(percentile(0.005), white - 120)
  const scale = 255 / (white - black)
  for (let y = 0; y < height; y++) {
    const above = Math.max(0, y - 1) * width
    const center = y * width
    const below = Math.min(height - 1, y + 1) * width
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - 1)
      const right = Math.min(width - 1, x + 1)
      const horizontal = (row: number) => luminance[row + left]! + 2 * luminance[row + x]! + luminance[row + right]!
      const blur = (horizontal(above) + 2 * horizontal(center) + horizontal(below)) / 16
      const value = luminance[center + x]!
      const detail = value - blur
      const sharpened = value + (Math.abs(detail) >= 2 ? 0.75 * detail : 0)
      const shift = (sharpened - black) * scale - value
      const j = (center + x) * 4
      for (let channel = 0; channel < 3; channel++) data[j + channel] = data[j + channel]! + shift
    }
  }
}
