import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "./style.css"

function App() {
  // The fx terminal mounts here in build step 4.
  return <main className="h-dvh bg-neutral-950 p-3 font-mono text-sm text-neutral-300">Tutomation</main>
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
