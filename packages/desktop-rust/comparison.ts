// Developer-only comparison with the first preview. Never bundled by preview.ts.
import { bridge } from "./bridge"
import { isolated } from "./environment"
import path from "node:path"

const [binary, mode] = process.argv.slice(2)
const root = process.cwd()
if (
  !binary ||
  !path.isAbsolute(binary) ||
  !["blank", "history"].includes(mode) ||
  process.env.OPENCODE_DB !== path.join(root, "bharatcode.db")
)
  throw new Error("Use launch.ts")
const server = await bridge(mode === "history")
const app = Bun.spawn([binary, "--server", server.url], {
  cwd: root,
  env: { ...isolated(root), OPENCODE_SERVER_PASSWORD: server.password, OPENCODE_NO_LOCAL_SERVER: "1" },
  stdout: "inherit",
  stderr: "inherit",
})
const code = await app.exited
await server.listener.stop(true)
process.exit(code)
