import path from "node:path"
import { bridge } from "./bridge"
import { isolated } from "./environment"

const [binary, mode] = process.argv.slice(2)
const root = process.cwd()
if (
  !binary ||
  !path.isAbsolute(binary) ||
  !["history", "blank"].includes(mode) ||
  process.env.OPENCODE_DB !== path.join(root, "bharatcode.db") ||
  process.env.RUNE_DIRS_ROOT !== path.join(root, "rune")
)
  throw new Error("Use the preview launcher")

const { listener, password, url } = await bridge(mode === "history")
async function run() {
  try {
    const ready = await fetch(url + "/api/info", {
      headers: { authorization: "Basic " + btoa("opencode:" + password) },
      signal: AbortSignal.timeout(30000),
    })
    if (!ready.ok) throw new Error("Could not open the preview database")
    const app = Bun.spawn([binary, "--server", url], {
      cwd: root,
      env: { ...isolated(root), OPENCODE_SERVER_PASSWORD: password, OPENCODE_NO_LOCAL_SERVER: "1" },
      stdout: "inherit",
      stderr: "inherit",
    })
    return await app.exited
  } finally {
    // Only this private listener; never look up or stop a shared CLI service.
    await listener.stop(true)
  }
}
process.exit(await run())
