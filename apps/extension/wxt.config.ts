import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "wxt"

// fx's terminal runtime, served as an extension asset (its own relative URL breaks in dev pre-bundling).
const fxTermWasm = fileURLToPath(new URL("./node_modules/libfx/fx-term.wasm", import.meta.url))

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({
    plugins: [tailwindcss()],
    resolve: { alias: [{ find: /^@fx\/terminal\.wasm(?=\?|$)/, replacement: fxTermWasm }] },
  }),
  manifest: {
    name: "Tutomation",
    description: "Agent-first assistant for Udvash script evaluation",
    permissions: ["sidePanel", "tabs", "storage"],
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
    side_panel: { default_path: "sidepanel/index.html" },
  },
})
