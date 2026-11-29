/**
 * Runs the driver eval in parallel: `JOBS` vitest processes (default 6), each
 * a shard of the cases (`SHARD=k/n`), then merges their rows into one
 * report.md/report.json. Each process has its own copy of the commands' module
 * state, so cases cannot interfere. DRIVER_MODELS, REPEATS and ONLY pass through.
 *
 *   pnpm --filter extension eval:driver
 *   JOBS=3 ONLY=batch,resolve pnpm --filter extension eval:driver
 */
import { spawn } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(here, "../../../runs/driver-eval", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19))
const jobs = Math.max(1, Number(process.env.JOBS ?? 6))
await mkdir(out, { recursive: true })

const started = Date.now()
const codes = await Promise.all(
  Array.from({ length: jobs }, (_, k) =>
    new Promise((done) => {
      const child = spawn("pnpm", ["exec", "vitest", "run", "--config", "vitest.eval.config.ts", "--reporter", "dot"], {
        cwd: resolve(here, ".."),
        env: { ...process.env, SHARD: `${k}/${jobs}`, EVAL_OUT: out },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let log = ""
      child.stdout.on("data", (d) => (log += d))
      child.stderr.on("data", (d) => (log += d))
      child.on("close", (code) => {
        if (code) console.error(`shard ${k} exited ${code}:\n${log.slice(-2000)}`)
        done(code ?? 1)
      })
    }),
  ),
)

const rows = []
for (const name of (await readdir(out)).filter((f) => /^report\.shard-\d+\.json$/.test(f)).sort()) rows.push(...JSON.parse(await readFile(join(out, name), "utf8")))
const order = (o) => `${o.model} ${o.scenario} ${o.repeat}`
rows.sort((a, b) => order(a).localeCompare(order(b)))
await writeFile(join(out, "report.json"), JSON.stringify(rows, null, 2))
const lines = [`# Driver eval ${new Date().toISOString()}`, "", "| model | scenario | pass | failed checks | turns | cmds | failed cmds | s | in/out tokens |", "|---|---|---|---|---|---|---|---|---|"]
for (const o of rows) {
  const failed = Object.entries(o.checks).filter(([, v]) => !v).map(([k]) => k).join("; ")
  lines.push(`| ${o.model} | ${o.scenario} #${o.repeat} | ${o.passed ? "✓" : "✗"} | ${failed} | ${o.turns} | ${o.commands} | ${o.failedCommands} | ${o.seconds} | ${o.tokens.input}/${o.tokens.output} |`)
}
await writeFile(join(out, "report.md"), `${lines.join("\n")}\n`)

const passed = rows.filter((o) => o.passed).length
console.log(`${passed}/${rows.length} passed in ${Math.round((Date.now() - started) / 1000)}s (${jobs} parallel). Report: ${join(out, "report.md")}`)
for (const o of rows.filter((o) => !o.passed)) console.log(`  ✗ ${o.model} ${o.scenario} #${o.repeat}: ${Object.entries(o.checks).filter(([, v]) => !v).map(([k]) => k).join("; ") || o.error}`)
process.exit(codes.some(Boolean) || passed < rows.length ? 1 : 0)
