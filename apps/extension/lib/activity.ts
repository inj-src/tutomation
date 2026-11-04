/** A one-line "what is running" feed for the side panel header (e.g. the solver's current step). */
type Listener = (line: string | null) => void

const listeners = new Set<Listener>()
let current: string | null = null

export const activity = {
  current: () => current,
  set(line: string | null) {
    current = line
    for (const listener of listeners) listener(line)
  },
  subscribe(listener: Listener) {
    listeners.add(listener)
    listener(current)
    return () => void listeners.delete(listener)
  },
}
