import path from "node:path"
import { randomBytes } from "node:crypto"
import { mkdir, lstat, unlink, writeFile } from "node:fs/promises"
import { Capabilities } from "../core/src/capabilities"
import { authorized, type Diagnostic } from "./gateway"
import { desktopEnv, type Engine } from "./engine"

// Restrict diagnostics at creation, not just when preparing the ZIP. Only
// in-memory events for this launch, no prompts, model text, paths or tokens.
export function diagnostics() {
  const events: { time: number; event: string; status?: number }[] = []
  const record: Diagnostic = (event, status) => {
    if (
      ![
        "ready",
        "generation",
        "transport",
        "auth",
        "import",
        "catalog",
        "browse",
        "preferences",
        "stream",
        "cancel",
      ].includes(event)
    )
      return
    events.push({ time: Date.now(), event, status: Number.isInteger(status) ? status : undefined })
    if (events.length > 500) events.shift()
  }
  return {
    record,
    report: () => ({ version: 1, available: true, events: events.filter((x) => x.time > Date.now() - 86400000) }),
  }
}

export function browseConfig(root: string) {
  return {
    type: "local",
    command: [path.join(path.dirname(process.execPath), process.platform === "win32" ? "browse.exe" : "browse"), "mcp"],
    environment: {
      OPENCODE_BROWSER_HOME: path.join(root, "browse"),
      OPENCODE_BROWSER_PORT: "19990",
      OPENCODE_BROWSER_AUTO_UPDATE: "off",
      OPENCODE_BROWSER_UPDATE_CHECK: "0",
      OPENCODE_BROWSER_MCP_DIRECT: "1",
    },
    enabled: true,
  }
}

async function browse(root: string, action: string) {
  const marker = path.join(root, "browse-enabled")
  const cfg = browseConfig(root)
  if (action === "disconnect") {
    await unlink(marker).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
    })
    return "Disabled for the next launch. To unpair now, disconnect in the extension."
  }
  if (!(await Bun.file(cfg.command[0]).exists())) return "Browse is missing. Extract the full preview."
  const folder = cfg.environment.OPENCODE_BROWSER_HOME
  await mkdir(folder, { mode: 0o700, recursive: true })
  const stat = await lstat(folder)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe preview Browse directory")
  const pair = action === "browse"
  const proc = Bun.spawn([cfg.command[0], ...(pair ? ["pair", "--code-only"] : ["status", "--json"])], {
    env: { ...desktopEnv(root), ...cfg.environment },
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 35000,
    windowsHide: true,
  })
  const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  const output = text.trim()
  if (pair) {
    if (code !== 0 || !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(output))
      return "Couldn’t start the preview relay. Check port 19990 and try again."
    return "In BharatCode Browse, select 127.0.0.1:19990 and enter " + output + ". Then click Check."
  }
  const status = JSON.parse(output)
  if (!status?.extension?.connected) return "Waiting for the extension on 127.0.0.1:19990."
  await writeFile(marker, "enabled", { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  return "Connected. Reopen the preview to enable Browse in chats."
}

export async function integrations(root: string, data: string) {
  const store = Capabilities.store({ data, desktop: true })
  const overlay = await store.overlay()
  const enabled = await lstat(path.join(root, "browse-enabled")).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
  return {
    skills: overlay.skills?.paths ?? [],
    mcp: { ...overlay.mcp, ...(enabled?.isFile() ? { bharatcode_browse: browseConfig(root) } : {}) },
  }
}

export async function preferences(root: string, data: string, engine: Engine, log: ReturnType<typeof diagnostics>) {
  const { accountRuntime } = await import("./account-runtime")
  const store = Capabilities.store({ data, desktop: true })
  const key = randomBytes(32).toString("hex")
  const expected = Buffer.from("Bearer " + key)
  let expanded = false
  let browseStatus = (await Bun.file(path.join(root, "browse-enabled")).exists())
    ? "Enabled on port 19990. Click Check to verify the extension."
    : undefined
  let status = await accountRuntime.runPromise((account) => account.status())
  async function dispatch(action: string) {
    if (action === "status") status = await accountRuntime.runPromise((account) => account.status())
    if (action === "membership") process.send?.({ membership: true })
    if (["switch", "login", "logout"].includes(action)) {
      const active = await engine.request("/api/session/active")
      if (!active.ok || Object.keys((await active.json()).data).length)
        return "Wait for active chats to finish before changing accounts."
      if (action === "logout") await accountRuntime.runPromise((account) => account.logout())
      else {
        const { signIn } = await import("./signin")
        await signIn(undefined, action === "switch")
      }
      status = await accountRuntime.runPromise((account) => account.status())
      log.record("auth", 200)
    }
    if (["browse", "check", "disconnect"].includes(action)) {
      browseStatus = await browse(root, action)
      log.record("browse")
    }
    if (action === "marketplace") expanded = !expanded
    const change = /^(install|enable|disable|uninstall):([a-z0-9-]+)$/.exec(action)
    if (change) {
      await store.change(change[2], change[1] as Capabilities.Action)
      expanded = true
      return "Saved. Reopen the preview to apply your changes."
    }
    if (status.state === "connection-problem") return "Connection unavailable. Your saved login is retained."
    if (status.state !== "signed-in") return "Sign in to send a message. Local chats are preserved."
    return "Signed in · This preview keeps its own copy of your chats."
  }
  async function snapshot(notice: string) {
    const state = expanded ? await store.read() : undefined
    const signed = status.state === "signed-in"
    return {
      account:
        status.state === "signed-in" ? "BharatCode · " + (status.email ?? status.name ?? "Signed in") : "BharatCode",
      signed,
      notice,
      browse: browseStatus,
      marketplace:
        state &&
        Capabilities.catalog.map((item) => ({
          id: item.id,
          name: item.name,
          bundled: item.trust === "bundled",
          description: item.description + " " + item.permissions.map((p) => p.replaceAll("_", " ")).join(", "),
          installed: !!state.installed[item.id],
          enabled: !!state.installed[item.id]?.enabled,
        })),
    }
  }

  let locked = false
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 9_600_044,
    error() {
      return new Response(null, { status: 500 })
    },
    async fetch(request, server) {
      if (!authorized(request, server.port!, expected)) return new Response(null, { status: 401 })
      if (request.method !== "POST") return new Response(null, { status: 404 })
      const route = new URL(request.url).pathname
      if (route === "/dictation") {
        if (request.headers.get("content-type") !== "audio/wav") return new Response(null, { status: 415 })
        const audio = Buffer.from(await request.arrayBuffer())
        if (
          audio.length <= 44 ||
          audio.toString("ascii", 0, 4) !== "RIFF" ||
          audio.toString("ascii", 8, 12) !== "WAVE" ||
          audio.readUInt32LE(40) !== audio.length - 44
        )
          return new Response(null, { status: 400 })
        const { dictationRuntime } = await import("./account-runtime")
        const result = await dictationRuntime
          .runPromise((s) => s.transcribe({ audio: audio.toString("base64"), mimeType: "audio/wav" }))
          .catch((error) => ({ status: error?.reason === "sign_in" ? 401 : error?.reason === "access" ? 403 : 503 }))
        const body = "text" in result ? result.text : ""
        return new Response(body, {
          status: "status" in result ? result.status : 200,
          headers: {
            "content-type": "text/plain;charset=UTF-8",
            "content-length": String(Buffer.byteLength(body)),
            "cache-control": "no-store",
            connection: "close",
          },
        })
      }
      if (route !== "/preferences") return new Response(null, { status: 404 })
      if (Number(request.headers.get("content-length")) > 2048) return new Response(null, { status: 413 })
      const action = (await request.json().catch(() => null))?.action
      if (typeof action !== "string") return new Response(null, { status: 400 })
      const reply = (value: unknown) => {
        const text = JSON.stringify(value)
        return new Response(text, {
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(text)),
            "cache-control": "no-store",
            connection: "close",
          },
        })
      }
      if (action === "diagnostics") return reply(log.report())
      if (locked) return reply(await snapshot("Please wait for the current action."))
      locked = true
      try {
        const notice = await dispatch(action).catch(() => {
          log.record("preferences", 500)
          return "Couldn’t complete this action. Refresh your account and try again."
        })
        return reply(await snapshot(notice))
      } finally {
        locked = false
      }
    },
  })
  return { listener, env: { BC_PREFERENCES_PORT: String(listener.port), BC_PREFERENCES_KEY: key } }
}
