import { randomBytes } from "node:crypto"
import path from "node:path"
import { lstat, mkdir, realpath, rename, writeFile, unlink } from "node:fs/promises"
import { isolated } from "./environment"
import { gateway, type CodingModel, type Diagnostic, type Generate } from "./gateway"

import { release as version } from "./pins"
export { version }
export const engineName = process.platform === "win32" ? "bharatcode-server.exe" : "bharatcode-server"

export async function engineDirectory(parent: string) {
  const root = path.join(await realpath(parent), "desktop-v2")
  await mkdir(root, { mode: 0o700, recursive: true })
  const stat = await lstat(root)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(root)) !== root)
    throw new Error("Unsafe preview server directory")
  return root
}

export function desktopEnv(root: string) {
  const env = isolated(root)
  // Do not forward build-runner keys, API credentials, cloud login overrides,
  // global OpenCode settings or custom command injection into the child tree.
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      /^(?:SystemDrive|SystemRoot|windir|ComSpec|PATH|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|PROCESSOR_ARCHITECTURE|COMPUTERNAME|NUMBER_OF_PROCESSORS|OS|USER|USERNAME|LOGNAME|SHELL|TERM|LANG|LC_\w+|DISPLAY|__CF_USER_TEXT_ENCODING|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|RUNE_DIRS_ROOT|OPENCODE_(?:CLIENT|TEST_HOME|DB|DISABLE_\w+))$/i.test(
        key,
      ),
    ),
  )
  return {
    ...clean,
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_NO_LOCAL_SERVER: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  }
}

export function configuration(models: CodingModel[], endpoint: { baseURL: string; key: string }) {
  if (models.length === 0) throw new Error("Cannot load BharatCode models.")
  const confirm = ["shell", "edit", "patch", "write", "external_directory", "browser"]
  return {
    model: { providerID: "bharatcode", model: models[0].id },
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "bharatcode", effect: "allow" },
      { action: "integration.connect", resource: "*", effect: "deny" },
      { action: "websearch.use", resource: "*", effect: "deny" },
      { action: "experimental.server.pair", resource: "*", effect: "deny" },
      ...confirm.map((action) => ({ action: "experimental.tool.auto", resource: action + ":*", effect: "deny" })),
    ],
    permissions: confirm.map((action) => ({
      action,
      resource: "*",
      effect: "ask",
    })),
    providers: {
      bharatcode: {
        name: "BharatCode",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: endpoint.baseURL, apiKey: endpoint.key },
        compatibility: { maxTokensField: "max_tokens" },
        models: Object.fromEntries(
          models.map((m) => [
            m.id,
            {
              name: m.name,
              family: m.id,
              limit: { context: m.context, output: m.output },
              capabilities: { tools: m.tools, input: m.input, output: ["text"], reasoning: { supported: m.reasoning } },
              variants: (m.variants ?? []).map((id) => ({ id, body: { reasoning_effort: id } })),
            },
          ]),
        ),
      },
    },
  }
}

export type Engine = {
  url: string
  password: string
  workspace: string
  request: (route: string, init?: RequestInit) => Promise<Response>
  stop: () => Promise<void>
  exited: Promise<number>
}
export type EngineOptions = {
  executable: string
  root: string
  database?: string
  models: CodingModel[]
  integrations?: { skills: string[]; mcp: Record<string, unknown> }
  send?: Generate
  record?: Diagnostic
  // Rune scopes persisted tabs and the boot cache by explicit server origin.
  // Rebind only a port from our own prior launch; never adopt another server.
  restoreWindow?: boolean
}

async function previousPort(file: string) {
  const stat = await lstat(file).catch(() => undefined)
  if (!stat?.isFile() || stat.size > 5) return "0"
  const value = await Bun.file(file)
    .text()
    .catch(() => "0")
  return /^[1-9]\d{3,4}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535 ? value : "0"
}

async function rememberPort(file: string, url: string) {
  const staged = file + "." + randomBytes(12).toString("hex")
  await writeFile(staged, new URL(url).port, { flag: "wx", mode: 0o600 })
  try {
    await rename(staged, file)
  } finally {
    await unlink(staged).catch(() => {})
  }
}

async function readyLine(output: ReadableStream<Uint8Array>) {
  const reader = output.getReader()
  let pending = ""
  const decoder = new TextDecoder()
  try {
    while (pending.length < 4096) {
      const { done, value } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      if (!pending.includes("\n")) continue
      const first = pending.split("\n", 1)[0]
      const { url } = JSON.parse(first)
      if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || new URL(url).origin !== url)
        break
      return url
    }
    throw new Error("Could not open the preview server.")
  } finally {
    reader.releaseLock()
    void output.pipeTo(new WritableStream({ write() {} })).catch(() => {})
  }
}

async function deadline<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Could not open the preview server in time.")), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// serve --stdio makes the server a child, not a global service. Closing its
// private stdin releases just this lease; never look up or signal a system CLI.
export async function startEngine(options: EngineOptions): Promise<Engine> {
  const { root, models, executable, record = () => {} } = options
  if (
    options.database &&
    (path.dirname(options.database) !== root || !/^import-[a-f0-9-]+\.db$/.test(path.basename(options.database)))
  )
    throw new Error("Unsafe preview import destination")
  if (!path.isAbsolute(executable) || !path.isAbsolute(root) || !(await Bun.file(executable).exists()))
    throw new Error("Extract the whole preview archive, including the private server.")
  const workspace = path.join(root, "workspace")
  await mkdir(workspace, { mode: 0o700, recursive: true })
  if ((await lstat(workspace)).isSymbolicLink() || (await realpath(workspace)) !== workspace)
    throw new Error("Unsafe preview workspace")
  // Disabling model downloads alone still loads the baked-in snapshot while
  // per-location policy is initializing. Supply an explicit empty discovery
  // source so the first non-empty update can only be our managed catalog.
  const discovery = path.join(root, "builtin-models.json")
  await writeFile(discovery, "{}", { mode: 0o600, flag: "wx" }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e
  })
  const file = await lstat(discovery)
  if (!file.isFile() || file.size !== 2 || (await Bun.file(discovery).text()) !== "{}")
    throw new Error("Unsafe preview model source")
  const endpoint = gateway(models, options.send, record)
  const password = randomBytes(32).toString("hex")
  const portFile = path.join(root, "desktop-port")
  const restore = options.restoreWindow && !options.database
  const requested = restore ? await previousPort(portFile) : "0"
  const start = () =>
    Bun.spawn([executable, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", requested], {
      cwd: workspace,
      env: {
        ...desktopEnv(root),
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_MODELS_PATH: discovery,
        OPENCODE_DB: options.database ?? path.join(root, "bharatcode.db"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...configuration(models, endpoint), ...options.integrations }),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
    })
  const child = await Promise.resolve()
    .then(start)
    .catch(async (error) => {
      await endpoint.listener.stop(true)
      throw error
    })
  let stopped = false
  async function stop() {
    if (stopped) return
    stopped = true
    try {
      child.stdin.end()
      await deadline(child.exited, 12000)
    } catch {
      if (child.exitCode === null) child.kill()
      await child.exited
    } finally {
      await endpoint.listener.stop(true)
    }
  }
  try {
    const url = await deadline(readyLine(child.stdout), 30000)
    const auth = "Basic " + Buffer.from("opencode:" + password).toString("base64")
    function request(route: string, init?: RequestInit) {
      if (!route.startsWith("/api/")) throw new Error("Invalid server request.")
      const headers = new Headers(init?.headers)
      headers.set("authorization", auth)
      return fetch(url + route, { signal: AbortSignal.timeout(15000), ...init, headers, redirect: "error" })
    }
    const info = await request("/api/info")
    if (!info.ok || (await info.json()).version !== version) throw new Error("Unsafe preview server version")
    const anonymous = await fetch(url + "/api/session", { redirect: "error", signal: AbortSignal.timeout(3000) })
    await anonymous.body?.cancel()
    if (![401, 403].includes(anonymous.status)) throw new Error("Unsafe preview server authentication")
    // Provider discovery is asynchronous even with an inline configuration.
    const until = Date.now() + 20000
    while (true) {
      const res = await request("/api/model")
      const data: { id: string; providerID: string; enabled: boolean }[] = res.ok ? (await res.json()).data : []
      if (
        data.length === models.length &&
        models.every((m) => data.some((x) => x.id === m.id && x.providerID === "bharatcode" && x.enabled))
      )
        break
      if (Date.now() >= until) throw new Error("Cannot load BharatCode models from the preview server.")
      await Bun.sleep(125)
    }
    record("ready")
    if (restore && requested !== new URL(url).port) await rememberPort(portFile, url).catch(() => {})
    return { url, password, request, stop, workspace, exited: child.exited }
  } catch (error) {
    await stop()
    if (requested !== "0") {
      // The old address may have been claimed during downtime. A completely
      // new child, capability and port are safer than reusing an untrusted URL.
      const fresh = await startEngine({ ...options, restoreWindow: false })
      await rememberPort(portFile, fresh.url).catch(() => {})
      return fresh
    }
    throw error
  }
}
