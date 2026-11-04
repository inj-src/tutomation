import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "wxt"

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: "Tutomation",
    description: "Agent-first assistant for Udvash script evaluation",
    permissions: ["sidePanel", "tabs", "storage"],
    host_permissions: [
      "https://teacher.udvash-unmesh.com/*",
      "https://ums-public-saq.s3-ap-southeast-1.amazonaws.com/*",
      "https://ums-public-online-written.s3-ap-southeast-1.amazonaws.com/*",
      "http://127.0.0.1:10531/*",
    ],
    action: { default_title: "Open Tutomation" },
    side_panel: { default_path: "sidepanel/index.html" },
  },
})
