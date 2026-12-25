import path from "node:path"
import { catalog } from "./gateway"
import { desktopEnv, engineDirectory, engineName, startEngine, type Engine } from "./engine"
import { importHistory } from "./history"
import { diagnostics, integrations, preferences } from "./preferences"

import { Database } from "bun:sqlite"

const [binary, mode] = process.argv.slice(2)
const root = process.cwd()
if (
  !binary ||
  !path.isAbsolute(binary) ||
  !["preview", "switch", "check", "verify", "logout"].includes(mode) ||
  process.env.OPENCODE_DB !== path.join(root, "bharatcode.db") ||
  process.env.RUNE_DIRS_ROOT !== path.join(root, "rune")
)
  throw new Error("Use the preview launcher")

const guard = new Database(path.join(root, "preview-lock.db"), { create: true })
guard.exec("BEGIN EXCLUSIVE")
{
  const { Path } = await import("../core/src/global")

  if (!Path.auth.startsWith(root + path.sep)) throw new Error("Unsafe preview profile")
  if (mode === "logout") {
    const { accountRuntime } = await import("./account-runtime")
    await accountRuntime.runPromise((account) => account.logout())
    process.exit(0)
  }
  if (mode === "preview" || mode === "switch") {
    const { signIn } = await import("./signin")
    try {
      await signIn(undefined, mode === "switch")
    } catch (error) {
      // Keep callback URLs, identity, tokens and provider responses out of logs.
      if (error && typeof error === "object" && "_tag" in error) {
        if (error._tag === "BharatCodeOAuthError" && "reason" in error)
          console.error("Preview authorization failed:", error.reason)
        if (error._tag === "BharatCodeServiceError" && "status" in error)
          console.error("Preview account verification failed: HTTP", error.status)
      }
      throw error
    }
  }
}

async function verify(engine: Engine) {
  const read = async (route: string) => {
    const response = await engine.request("/api/session" + route)
    if (!response.ok) throw new Error("Could not open the preview history.")
    return (await response.json()).data
  }
  const sessions = await read("?limit=100")
  let messages = 0
  for (const session of sessions) {
    messages += (await read("/" + encodeURIComponent(session.id) + "/message?order=desc&limit=100")).length
  }
  console.log("Sampled preview chats:", sessions.length, "messages:", messages)
}

async function run() {
  const models = await catalog()
  const directory = await engineDirectory(root)
  const options = { executable: path.join(path.dirname(process.execPath), engineName), root: directory, models }
  if (mode !== "check")
    await importHistory(path.join(root, "bharatcode.db"), options, process.env.BHARATCODE_MIGRATION_SOURCE)
  const { Path } = await import("../core/src/global")
  const log = diagnostics()
  const interactive = mode === "preview" || mode === "switch"
  const engine = await startEngine({
    ...options,
    restoreWindow: interactive,
    integrations: interactive ? await integrations(directory, Path.data) : undefined,
    send: interactive ? undefined : async () => new Response(null, { status: 403 }),
    record: log.record,
  })
  try {
    if (mode === "verify") {
      await verify(engine)
      return 0
    }
    if (mode === "check") {
      console.log("Isolated preview server and BharatCode catalog OK")
      return 0
    }
    const control = await preferences(directory, Path.data, engine, log)
    try {
      const app = Bun.spawn([binary, "--server", engine.url], {
        cwd: engine.workspace,
        env: { ...desktopEnv(directory), ...control.env, OPENCODE_SERVER_PASSWORD: engine.password },
        stdout: "ignore",
        stderr: "ignore",
      })
      return await app.exited
    } finally {
      await control.listener.stop(true)
    }
  } finally {
    await engine.stop()
  }
}

process.exit(await run().finally(() => guard.close()))
