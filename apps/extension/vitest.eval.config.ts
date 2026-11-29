import { defineConfig } from "vitest/config"

/** The driver eval talks to the real model: run it on purpose (`pnpm eval:driver`), never with `pnpm test`. */
export default defineConfig({
  test: {
    include: ["eval/**/*.eval.ts"],
    environment: "node",
    fileParallelism: false,
    reporters: ["verbose"],
  },
})
