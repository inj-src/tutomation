import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "wxt"

import { startRunsServer } from "./dev/runs-server"

// fx's terminal runtime, served as an extension asset (its own relative URL breaks in dev pre-bundling).
const fxTermWasm = fileURLToPath(new URL("./node_modules/libfx/fx-term.wasm", import.meta.url))
// The dev build sends each graded script here; the runs server writes them to the repo's runs/ folder.
const runsDir = fileURLToPath(new URL("../../runs", import.meta.url))
let stopRunsServer: (() => Promise<void>) | null = null

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  hooks: {
    "server:started": async () => {
      try {
        stopRunsServer = await startRunsServer(runsDir)
      } catch (error) {
        console.warn(`Runs server did not start (${error instanceof Error ? error.message : error}); graded scripts stay in the extension only.`)
      }
    },
    "server:closed": async () => {
      await stopRunsServer?.()
      stopRunsServer = null
    },
  },
  vite: () => ({
    plugins: [tailwindcss()],
    resolve: { alias: [{ find: /^@fx\/terminal\.wasm(?=\?|$)/, replacement: fxTermWasm }] },
  }),
  // The dev server's build is named "Dev: Tutomation", so chrome://extensions shows which one is loaded.
  manifest: ({ command }) => ({
    name: command === "serve" ? "Dev: Tutomation" : "Tutomation",
    description: "Agent-first assistant for Udvash script evaluation",
    permissions: ["sidePanel", "tabs", "storage", "scripting"],
    host_permissions: [
      "https://teacher.udvash-unmesh.com/*",
      "https://ums-public-saq.s3-ap-southeast-1.amazonaws.com/*",
      "https://ums-public-online-written.s3-ap-southeast-1.amazonaws.com/*",
      // The fx terminal and the solver talk to ChatGPT (Codex) directly from the extension.
      "https://chatgpt.com/*",
      "https://auth.openai.com/*",
      // Only for chrome.tabs.captureVisibleTab (scrape's screenshot of the question and
      // sample answer): Chrome accepts no per-site permission for screenshots. Content
      // scripts still run only on the Udvash portal.
      "<all_urls>",
    ],
    // fx runs as WebAssembly in the side panel.
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    action: { default_title: "Open Tutomation" },
    // The toolbar click opens the side panel (background.ts), so the same click by keyboard does too.
    commands: { _execute_action: { suggested_key: { default: "Alt+Shift+G" }, description: "Open the Tutomation side panel" } },
    side_panel: { default_path: "sidepanel/index.html" },
  }),
})
