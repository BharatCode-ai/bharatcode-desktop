import path from "node:path"
import { bridge } from "./bridge"
import { isolated } from "./environment"
import { Database } from "bun:sqlite"
import { reconcile, type Choice } from "./profile"

const [binary, mode] = process.argv.slice(2)
const root = process.cwd()
if (
  !binary ||
  !path.isAbsolute(binary) ||
  !["history", "blank", "preview", "switch", "check", "verify", "logout"].includes(mode) ||
  process.env.OPENCODE_DB !== path.join(root, "bharatcode.db") ||
  process.env.RUNE_DIRS_ROOT !== path.join(root, "rune")
)
  throw new Error("Use the preview launcher")

const guard = new Database(path.join(root, "preview-lock.db"), { create: true })
guard.exec("BEGIN EXCLUSIVE")
if (mode !== "history" && mode !== "blank") {
  const { Path } = await import("../core/src/global")
  const db = await import("../core/src/database/database")
  if (!Path.auth.startsWith(root + path.sep) || db.path() !== process.env.OPENCODE_DB)
    throw new Error("Unsafe preview profile")
  if (mode === "logout") {
    const { AppRuntime } = await import("../opencode/src/effect/app-runtime")
    const { BharatCodeAccount } = await import("../opencode/src/bharatcode/account")
    await AppRuntime.runPromise(BharatCodeAccount.use.logout())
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
const { listener, password, url } = await bridge(mode === "history" || mode === "verify")
async function run() {
  try {
    const ready = await fetch(url + "/api/info", {
      headers: { authorization: "Basic " + btoa("opencode:" + password) },
      signal: AbortSignal.timeout(30000),
    })
    if (!ready.ok) throw new Error("Could not open the preview database")
    if (mode === "check" || mode === "preview" || mode === "switch" || mode === "verify") {
      const res = await fetch(url + "/api/model", {
        headers: { authorization: "Basic " + btoa("opencode:" + password) },
        signal: AbortSignal.timeout(30000),
      })
      const models: Choice[] = res.ok ? (await res.json()).data : []
      if (!Array.isArray(models) || !models.length || models.some((m) => m.providerID !== "bharatcode" || !m.id))
        throw new Error("Cannot load BharatCode models. Check your connection and reopen the preview.")
      if (mode !== "check") reconcile(process.env.OPENCODE_DB!, models)
      if (mode === "verify") {
        const read = async (route: string) => {
          const response = await fetch(url + "/api/session" + route, {
            headers: { authorization: "Basic " + btoa("opencode:" + password) },
            signal: AbortSignal.timeout(30000),
          })
          if (!response.ok) throw new Error("Could not open the preview history.")
          return (await response.json()).data
        }
        const sessions = await read("?limit=100")
        let messages = 0
        for (const session of sessions) {
          messages += (await read("/" + encodeURIComponent(session.id) + "/message?order=desc&limit=100")).length
        }
        console.log("Sampled preview chats:", sessions.length, "messages:", messages)
        return 0
      }
      if (mode === "check") {
        console.log("Isolated preview server and BharatCode catalog OK")
        return 0
      }
    }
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
    guard.close()
  }
}
process.exit(await run())
