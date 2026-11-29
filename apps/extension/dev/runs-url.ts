/**
 * Where the dev build sends each graded script, to be written to the repo's
 * `runs/` folder (see dev/runs-server.ts). Its own module so the extension can
 * import it without pulling in the Node-only server.
 */
export const RUNS_PORT = 8732
export const RUNS_URL = `http://127.0.0.1:${RUNS_PORT}/runs`
