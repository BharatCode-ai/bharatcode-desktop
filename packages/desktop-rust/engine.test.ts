import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, mkdir, realpath, rm, writeFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { gateway, type CodingModel, type Generate } from "./gateway"
import { configuration, desktopEnv, engineDirectory, startEngine, type Engine } from "./engine"
import { importHistory } from "./history"
import { browseConfig, diagnostics } from "./preferences"
import { isolated } from "./environment"
import { desktop } from "./profile"
import { windowsCredentialStore } from "../core/src/util/windows-credential-store"

const executable = process.env.BC_ENGINE_TEST
const models: CodingModel[] = [
  {
    id: "test-model",
    name: "Test coding model",
    context: 260000,
    output: 16000,
    input: ["text", "image"],
    reasoning: true,
    tools: true,
  },
  { id: "lite", name: "Lite", context: 90000, output: 4000, input: ["text"], reasoning: false, tools: true },
]
const model = { providerID: "bharatcode", id: "test-model" }

function response(text: string) {
  const chunk = {
    id: "choice",
    model: model.id,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  }
  const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
  return new Response(
    "data: " + JSON.stringify(chunk) + "\n\ndata: " + JSON.stringify(finish) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}

test("only the loopback bearer and published model IDs authorize a generation", async () => {
  const log = diagnostics()
  const used: string[] = []
  const server = gateway(
    models,
    async (body) => {
      used.push(body)
      return Response.json(
        { error: { code: "subscription_required", message: "private" } },
        { status: 402, headers: { "set-cookie": "secret" } },
      )
    },
    log.record,
  )
  try {
    const url = server.baseURL + "/chat/completions"
    const post = async (id: string, extra: Record<string, string> = {}, route = url) =>
      fetch(route, {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "private" }], model: id }),
        headers: { authorization: "Bearer " + server.key, ...extra },
      })
    expect((await post(model.id, { authorization: "" })).status).toBe(401)
    expect((await post(model.id, { origin: "https://example.org" })).status).toBe(401)
    expect((await post("retired")).status).toBe(400)
    expect((await post(model.id, {}, url + "?upstream=x")).status).toBe(404)
    expect((await post(model.id, {}, server.baseURL + "/secrets")).status).toBe(404)
    expect(used).toHaveLength(0)
    const denied = await post(model.id)
    expect(denied.status).toBe(402)
    expect(denied.headers.has("set-cookie")).toBe(false)
    expect(await denied.text()).toContain("https://bharatcode.ai/account#student-email-title")
    expect(used).toHaveLength(1)
    log.record("private")
    expect(JSON.stringify(log.report())).not.toContain("private")
    expect(log.report().events[0].status).toBe(402)
  } finally {
    await server.listener.stop(true)
  }
})

test("isolated service has one managed provider; no user credentials in its environment", () => {
  const opts = configuration(models, { baseURL: "http://127.0.0.1:1/v1", key: "local" })
  expect(Object.keys(opts.providers)).toEqual(["bharatcode"])
  expect(opts.providers.bharatcode.models.lite.limit.context).toBe(90000)
  expect(opts.providers.bharatcode.models.lite.capabilities.reasoning.supported).toBe(false)
  const env = desktopEnv(tmpdir())
  expect(Object.keys(env).filter((k) => /TOKEN|SECRET|PASSWORD|KEY|AUTH|^BHARATCODE/i.test(k))).toEqual([])
  expect(env.OPENCODE_NO_LOCAL_SERVER).toBe("1")
  expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1")
})

function api(engine: Engine) {
  return async (route: string, body?: unknown, method?: string) => {
    const res = await engine.request("/api/" + route, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) throw new Error(route + " failed with HTTP " + res.status)
    if (res.status === 204) return
    const text = await res.text()
    return text ? JSON.parse(text) : undefined
  }
}

async function fixture(run: (input: { parent: string; root: string; project: string }) => Promise<void>) {
  const parent = await mkdtemp(path.join(await realpath(tmpdir()), "bc-full-"))
  const root = await engineDirectory(parent)
  const project = path.join(parent, "example project")
  try {
    await mkdir(project)
    await writeFile(path.join(project, "example.txt"), "read-only example")
    await run({ parent, root, project })
  } finally {
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}

test.skipIf(!executable)(
  "real 2.6.1 API: prompts, approvals, forms, archive, files, queue, PTY and goals",
  async () =>
    fixture(async ({ root, project }) => {
      const engine = await startEngine({ root, models, executable: executable!, send: async () => response("Hi") })
      try {
        const req = api(engine)
        const location = { directory: project }
        const { data: session } = await req("session", { title: "Example", model, location })
        const chat = "session/" + session.id
        // Direct approval RPCs do not wait for per-directory agent discovery.
        // Unlike the real prompt runner, they fail closed until the agent exists.
        const until = Date.now() + 10000
        while (
          !(await req("model?location[directory]=" + encodeURIComponent(project))).data.some(
            (a: { id: string }) => a.id === model.id,
          )
        ) {
          if (Date.now() > until) throw new Error("Project agents did not load")
          await Bun.sleep(50)
        }
        expect(
          (await req(chat + "/permission", { id: "per_check", action: "shell", resources: ["echo hello"] })).data
            .effect,
        ).toBe("ask")
        await req(chat + "/permission/per_check/reply", { decision: "reject" })
        expect((await req(chat + "/permission")).data).toEqual([])
        await req(chat + "/form", {
          id: "frm_check",
          title: "Test",
          fields: [{ type: "string", key: "name", required: true }],
        })
        expect((await req(chat + "/form")).data[0].id).toBe("frm_check")
        await req(chat + "/form/frm_check/reply", { answer: { name: "example" } })
        await req(chat + "/prompt", { id: "msg_queue", text: "Queued", resume: false })
        expect((await req(chat + "/inbox")).data[0].id).toBe("msg_queue")
        await req(chat + "/inbox/msg_queue", undefined, "DELETE")
        expect((await req(chat + "/inbox")).data).toEqual([])
        expect((await req("rpc/opencode.goal/get", { input: { sessionID: session.id } })).output).toBeNull()
        expect((await req("fs/list?location[directory]=" + encodeURIComponent(project))).data[0].path).toBe(
          "example.txt",
        )
        expect((await req("pty")).data).toEqual([])
        expect((await req("mcp")).data).toEqual([])
        await req(chat, { title: "Renamed", archived: true }, "PATCH")
        expect((await req(chat)).data.time.archived).toBeNumber()
        await req(chat, { archived: false }, "PATCH")
        expect((await req(chat)).data.title).toBe("Renamed")
        await req(chat, undefined, "DELETE")
        expect((await engine.request("/api/" + chat)).status).toBe(404)
      } finally {
        await engine.stop()
      }
    }),
  45000,
)

async function eventually<T>(read: () => Promise<T>, ready: (item: T) => boolean, ms = 12000) {
  const until = Date.now() + ms
  while (true) {
    const value = await read()
    if (ready(value)) return value
    if (Date.now() > until) throw new Error("Timed out waiting for the private server")
    await Bun.sleep(100)
  }
}

test.skipIf(!executable)(
  "a real agent waits for approval and recovers from a transport failure without repeating a completed tool",
  async () =>
    fixture(async ({ root, project }) => {
      // The regular CLI's per-project settings must not reconfigure the
      // preview's provider, attach an external integration or allow a tool.
      const local = {
        model: "other/location",
        permission: { bash: "allow", shell: "allow" },
        provider: {
          other: {
            name: "Other",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:1/v1", apiKey: "mock" },
            models: { location: { name: "Other" } },
          },
        },
      }
      await writeFile(path.join(project, "opencode.json"), JSON.stringify(local))
      const turns: string[] = []
      const send: Generate = async (body) => {
        if (!JSON.parse(body).tools) return response("Test")
        turns.push(body)
        if (turns.length === 2) throw new Error("simulated offline")
        if (turns.length > 1) return response("Confirmed")
        const chunk = {
          id: "tool",
          object: "chat.completion.chunk",
          model: model.id,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "shell", arguments: JSON.stringify({ command: "echo preview-smoke" }) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }
        return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
      }
      const engine = await startEngine({ root, models, executable: executable!, send })
      try {
        const req = api(engine)
        const { data: s } = await req("session", { title: "Smoke", model, location: { directory: project } })
        const route = "session/" + s.id
        const entries = (
          await eventually(
            () => req("model?location[directory]=" + encodeURIComponent(project)),
            (v) => v.data.length > 0,
          )
        ).data
        expect(entries.length).toBe(models.length)
        expect(entries.every((m: { providerID: string }) => m.providerID === "bharatcode")).toBe(true)
        await req(route + "/prompt", { text: "Run sample" })
        const pending = await eventually(
          () => req(route + "/permission"),
          (x) => x.data.length > 0,
        )
        expect(pending.data[0].action).toBe("shell")
        expect(pending.data[0].metadata.required).toBe(true)
        expect(turns.length).toBe(1)
        await req(route + "/permission/" + pending.data[0].id + "/reply", { decision: "once" })
        const messages = (
          await eventually(
            () => req(route + "/message"),
            (x) => x.data[0]?.type === "idle",
          )
        ).data
        expect(messages[0].outcome).toBe("succeeded")
        expect(turns).toHaveLength(3)
        expect(JSON.parse(turns[2]).messages.filter((m: { role: string }) => m.role === "tool")).toHaveLength(1)
        expect(messages[2].content[0].state.status).toBe("completed")
        expect(messages[2].content[0].state.content[0].text.trim()).toBe("preview-smoke")
        expect(JSON.parse(turns[1]).messages.filter((m: { role: string }) => m.role === "tool")).toHaveLength(1)
      } finally {
        await engine.stop()
      }
    }),
  50000,
)

test.skipIf(!executable)(
  "Git branch discovery, diff, worktree inventory and a real terminal in an isolated folder",
  async () =>
    fixture(async ({ root, project }) => {
      const git = (...args: string[]) => {
        const child = Bun.spawnSync(["git", ...args], {
          cwd: project,
          env: {
            ...desktopEnv(root),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          },
          stdout: "ignore",
          stderr: "inherit",
        })
        expect(child.exitCode).toBe(0)
      }
      git("init", "-b", "main")
      git("add", "example.txt")
      git("-c", "user.name=Preview", "-c", "user.email=preview@example.invalid", "commit", "-m", "Initial")
      await writeFile(path.join(project, "example.txt"), "local change\n")
      const engine = await startEngine({ root, models, executable: executable!, send: async () => response("test") })
      try {
        const req = api(engine)
        const loc = "?location[directory]=" + encodeURIComponent(project)
        const info = await req("location" + loc)
        const repo = await eventually(
          () => req("vcs" + loc),
          (v) => v.data.provider === "git",
        )
        expect(repo.data.branch.current).toBe("main")
        expect((await req("vcs/status" + loc)).data).toHaveLength(1)
        expect(JSON.stringify((await req("vcs/diff" + loc + "&mode=working")).data)).toContain("local change")
        await req("worktree/refresh", { projectID: info.project.id })
        const inventory = await req("worktree?projectID=" + info.project.id)
        expect(inventory.some((p: { directory: string }) => p.directory === project)).toBe(true)
        const command =
          process.platform === "win32" ? { command: "cmd.exe", args: ["/d", "/q"] } : { command: "/bin/sh", args: [] }
        const terminal = (await req("pty", { ...command, cwd: project, title: "Preview test" })).data
        expect((await req("pty/" + terminal.id)).data.title).toBe("Preview test")
        await req("pty/" + terminal.id, undefined, "DELETE")
        expect((await req("pty")).data).toEqual([])
      } finally {
        await engine.stop()
      }
    }),
  40000,
)

test.skipIf(!executable)(
  "packaged Browse pairs only in its test home and connects to the real MCP service",
  async () =>
    fixture(async ({ root }) => {
      const config = browseConfig(root)
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
      const port = probe.port!
      await probe.stop(true)
      config.command[0] = path.join(path.dirname(executable!), path.basename(config.command[0]))
      config.environment.OPENCODE_BROWSER_PORT = String(port)
      await mkdir(config.environment.OPENCODE_BROWSER_HOME, { recursive: true, mode: 0o700 })
      const run = (...args: string[]) =>
        Bun.spawn([config.command[0], ...args], {
          env: { ...desktopEnv(root), ...config.environment },
          cwd: root,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          windowsHide: true,
        })
      const relay = run("serve")
      try {
        const ready = await Promise.race([
          relay.stdout
            .getReader()
            .read()
            .then(({ value }) =>
              Buffer.from(value ?? [])
                .toString()
                .includes(":" + port),
            ),
          Bun.sleep(12000).then(() => false),
        ])
        expect(ready).toBe(true)
        expect(relay.exitCode).toBeNull()
        const pair = run("pair", "--code-only")
        const pairing = (await new Response(pair.stdout).text()).trim()
        expect(await pair.exited).toBe(0)
        expect(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(pairing)).toBe(true)
        const check = run("status", "--json")
        const status = await new Response(check.stdout).json()
        expect(await check.exited).toBe(0)
        expect(status.relay.running).toBe(true)
        expect(status.extension.connected).toBe(false)
        const engine = await startEngine({
          root,
          models,
          executable: executable!,
          send: async () => response("test"),
          integrations: { skills: [], mcp: { bharatcode_browse: config } },
        })
        try {
          const mcp = await eventually(
            () => api(engine)("mcp"),
            (v) => v.data[0]?.status?.status === "connected",
            15000,
          )
          expect(mcp.data[0].name).toBe("bharatcode_browse")
        } finally {
          await engine.stop()
        }
      } finally {
        if (relay.exitCode === null) relay.kill()
        await relay.exited
      }
    }),
  65000,
)

test.skipIf(!executable || !process.env.BC_NATIVE_TEST)(
  "the actual Rune client reads models, projects and an imported thread through the matching server",
  async () =>
    fixture(async ({ parent, root, project }) => {
      const file = path.join(parent, "preview.db")
      seed(file, project)
      const opts = { executable: executable!, root, models, send: async () => response("Test") }
      await importHistory(file, opts)
      const engine = await startEngine(opts)
      const seen = new Set<string>()
      const monitoring = new AbortController()
      const auth = "Basic " + Buffer.from("opencode:" + engine.password).toString("base64")
      const monitor = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (
            req.headers.get("authorization") !== auth ||
            req.headers.has("origin") ||
            !url.pathname.startsWith("/api/")
          )
            return new Response(null, { status: 401 })
          const headers = new Headers(req.headers)
          for (const key of ["host", "connection", "content-length", "accept-encoding"]) headers.delete(key)
          const res = await engine.request(url.pathname + url.search, {
            headers,
            method: req.method,
            signal: AbortSignal.any([req.signal, monitoring.signal]),
            body: ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer(),
          })
          if (res.ok && req.method === "GET" && res.headers.get("content-type")?.includes("application/json"))
            seen.add(url.pathname)
          // Preserve the response owner. In Bun 1.3, rewrapping the body of
          // a live SSE fetch can leave Bun.serve waiting after both ends exit.
          return res
        },
        error() {
          return new Response(null, { status: 502 })
        },
      })
      try {
        const app = Bun.spawn([process.env.BC_NATIVE_TEST!, "--server", "http://127.0.0.1:" + monitor.port], {
          env: {
            ...desktopEnv(root),
            OPENCODE_SERVER_PASSWORD: engine.password,
            ...(process.platform === "darwin" && process.env.CI ? { RUNE_CPU_FIRST: "only" } : {}),
          },
          cwd: engine.workspace,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        })
        try {
          const paths = ["project", "session", "model", "session/ses_alpha/message"]
          const until = Date.now() + 18000
          while (app.exitCode === null && Date.now() < until && !paths.every((r) => seen.has("/api/" + r)))
            await Bun.sleep(150)
          expect(app.exitCode).toBeNull()
          for (const route of paths) expect([...seen]).toContain("/api/" + route)
          console.log("Native preview received the project, model list, sessions and imported messages.")
        } finally {
          if (app.exitCode === null) app.kill()
          await app.exited
          console.log("Closed the disposable native window.")
        }
      } finally {
        // A forwarded /api/event stream never ends by itself. Close its
        // upstream before awaiting the observer's outstanding responses.
        monitoring.abort()
        try {
          await engine.stop()
          console.log("Closed the test backend.")
        } finally {
          await monitor.stop(true)
          console.log("Closed the test observer.")
        }
      }
    }),
  60000,
)

test.skipIf(!executable)(
  "real preview settings, account, synthetic dictation, skills and curated MCP changes stay isolated",
  async () =>
    fixture(async ({ parent }) => {
      const env = isolated(parent)
      const user = desktop(parent, env)
      const auth = JSON.stringify({
        bharatcode: { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 4102444800000 },
      })
      if (process.platform === "win32") {
        const helper = windowsCredentialStore(user.auth)
        helper.prepareParent()
        helper.publish(auth)
      } else {
        await mkdir(user.data, { recursive: true, mode: 0o700 })
        await writeFile(user.auth, auth, { mode: 0o600 })
      }
      let uploads = 0
      const mock = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const route = new URL(req.url).pathname
          if (route === "/api/model/v1/models" && !req.headers.has("authorization")) {
            const common = { owned_by: "bharatcode", status: "live", display_name: "Test" }
            return Response.json({
              object: "list",
              data: [
                {
                  ...common,
                  id: "coding-test",
                  modality: "chat",
                  endpoint: "/v1/chat/completions",
                  protocol: "openai_chat_completions",
                  context_window: 128000,
                  max_output_tokens: 4096,
                  metadata: { input: ["text"], output: ["text"], toolCalling: true, reasoning: false },
                },
                {
                  ...common,
                  id: "dictation-test",
                  modality: "audio_transcription",
                  endpoint: "/v1/audio/transcriptions",
                  protocol: "openai_audio_transcriptions",
                  max_input_mb: 2,
                  metadata: { input: ["audio"], output: ["text"] },
                },
              ],
            })
          }
          if (req.headers.get("authorization") !== "Bearer fixture-access") return new Response(null, { status: 401 })
          if (route === "/auth/v1/oauth/userinfo")
            return Response.json({ sub: "example", email: "preview@example.invalid" })
          if (route === "/api/model/v1/audio/transcriptions") {
            const form = await req.formData()
            if (form.get("model") === "dictation-test" && (form.get("file") as File).size === 3244) uploads++
            return Response.json({ text: "Test transcript" })
          }
          return new Response(null, { status: 404 })
        },
      })
      try {
        const origin = "http://127.0.0.1:" + mock.port
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "controls-probe.ts")], {
          cwd: parent,
          env: { ...env, BHARATCODE_AUTH_URL: origin, BHARATCODE_API_BASE_URL: origin },
          stderr: "inherit",
          stdout: "inherit",
          timeout: 45000,
        })
        expect(await child.exited).toBe(0)
        expect(uploads).toBe(1)
      } finally {
        await mock.stop(true)
      }
    }),
  60000,
)

test.skipIf(!executable)(
  "a failed import after the first session never publishes a partial database and can be retried",
  async () =>
    fixture(async ({ parent, root, project }) => {
      const file = path.join(parent, "preview.db")
      seed(file, project)
      const setDir = (value: string) => {
        const db = new Database(file, { readwrite: true })
        try {
          db.query("UPDATE session SET directory=? WHERE id='ses_beta'").run(value)
        } finally {
          db.close()
        }
      }
      setDir("../relative")
      const before = await Bun.file(file).bytes()
      let calls = 0
      const opts = {
        root,
        executable: executable!,
        models,
        send: async () => {
          calls++
          return response("unexpected")
        },
      }
      await expect(importHistory(file, opts)).rejects.toThrow("Unsafe preview chat directory")
      expect((await readdir(root)).filter((f) => f.startsWith("import-") || f.startsWith("bharatcode.db"))).toEqual([])
      expect(await Bun.file(file).bytes()).toEqual(before)
      setDir(project)
      expect(await importHistory(file, opts)).toEqual({ sessions: 2, messages: 3 })
      expect(calls).toBe(0)
    }),
  50000,
)

function seed(source: string, project: string) {
  const old = new Database(source, { create: true })
  try {
    old.exec(
      "CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,project_id TEXT,title TEXT,agent TEXT,directory TEXT,model TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER);" +
        "CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);" +
        "CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,data TEXT);" +
        "CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT)",
    )
    const add = old.query("INSERT INTO session VALUES(?,?,'global',?,'build',?,?,1000,3000,?)")
    add.run(
      "ses_alpha",
      null,
      "Old conversation",
      project,
      JSON.stringify({ providerID: "bharatcode", id: "retired" }),
      null,
    )
    add.run("ses_beta", "ses_alpha", "Archived subtask", project, JSON.stringify(model), 3010)
    old.exec("ALTER TABLE session ADD COLUMN goal TEXT")
    old
      .query("UPDATE session SET goal=? WHERE id='ses_alpha'")
      .run(JSON.stringify({ text: "Old objective", status: "active", created: 1000, updated: 2000 }))
    old
      .query("UPDATE session SET goal=? WHERE id='ses_beta'")
      .run(JSON.stringify({ text: "Done", status: "completed" }))
    const say = old.query("INSERT INTO message VALUES(?,'ses_alpha',?,?,?)")
    const part = old.query("INSERT INTO part VALUES(?,'ses_alpha',?,?)")
    say.run("msg_1", 1010, 1011, JSON.stringify({ role: "user" }))
    part.run("prt_1", "msg_1", JSON.stringify({ type: "text", text: "Old question" }))
    part.run(
      "prt_2",
      "msg_1",
      JSON.stringify({
        type: "file",
        url: "data:image/png;base64,aGVsbG8=",
        mime: "image/png",
        filename: "inline.png",
      }),
    )
    say.run(
      "msg_2",
      1020,
      1021,
      JSON.stringify({ role: "assistant", providerID: "bharatcode", modelID: "retired", finish: "tool-calls" }),
    )
    part.run(
      "prt_3",
      "msg_2",
      JSON.stringify({
        type: "tool",
        tool: "shell",
        callID: "call_old",
        state: { status: "completed", input: { command: "echo old" }, output: "old output" },
      }),
    )
    const extra = old.query("INSERT INTO session_message VALUES(?,'ses_alpha',?,?,?,?,?)")
    extra.run("msg_2", "assistant", -1, 1020, 1021, "{}")
    extra.run(
      "msg_3",
      "assistant",
      1,
      1030,
      1031,
      JSON.stringify({
        agent: "build",
        model,
        time: { created: 1030, completed: 1031 },
        content: [{ type: "text", text: "Old answer" }],
        finish: "stop",
      }),
    )
  } finally {
    old.close()
  }
}

test.skipIf(!executable)(
  "migration keeps old history and new turns, never replays a tool, and reopens without duplicating",
  async () =>
    fixture(async ({ parent, root, project }) => {
      const source = path.join(parent, "original.db")
      seed(source, project)
      const empty = path.join(parent, "empty project")
      await mkdir(empty)
      const db = new Database(source, { readwrite: true })
      try {
        db.exec("CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT,name TEXT,commands TEXT)")
        const put = db.query("INSERT INTO project VALUES(?,?,?,'{}')")
        put.run("original", project, "My folder")
        put.run("empty", empty, "No sessions")
        put.run("missing", path.join(parent, "absent"), "Missing")
      } finally {
        db.close()
      }
      const before = await Bun.file(source).bytes()
      const bodies: string[] = []
      const opts = {
        root,
        models,
        executable: executable!,
        send: async (body: string) => {
          bodies.push(body)
          return response("Continued")
        },
      }
      expect(await importHistory(source, opts)).toEqual({ sessions: 2, messages: 3 })
      expect(bodies).toEqual([])
      const engine = await startEngine(opts)
      const route = "session/ses_alpha"
      try {
        const req = api(engine)
        expect((await req(route)).data.title).toBe("Old conversation")
        const projects = await req("project")
        expect(projects.find((p: { name: string }) => p.name === "My folder")?.canonical).toBe(project)
        expect(projects.find((p: { name: string }) => p.name === "No sessions")?.canonical).toBe(empty)
        expect(projects.every((p: { commands: unknown }) => p.commands === undefined)).toBe(true)
        expect(
          (await req("session?limit=100")).data.some(
            (x: { location: { directory: string } }) => x.location?.directory === empty,
          ),
        ).toBe(false)
        const goal = (id: string) => req("rpc/opencode.goal/get", { input: { sessionID: id } })
        expect((await goal("ses_alpha")).output).toMatchObject({ status: "paused", objective: "Old objective" })
        expect((await goal("ses_beta")).output).toMatchObject({ status: "complete", objective: "Done" })
        expect(bodies).toEqual([])
        expect((await req("session/ses_beta")).data.parentID).toBe("ses_alpha")
        expect((await req("session/ses_beta")).data.time.archived).toBe(3010)
        const prior = (await req(route + "/message?order=asc")).data
        expect(prior.map((m: { id: string }) => m.id)).toEqual(["msg_1", "msg_2", "msg_3"])
        expect(prior[0].files[0].name).toBe("inline.png")
        expect(prior[1].content[0].state.content[0].text).toBe("old output")
        await req(route + "/prompt", { text: "New turn", model })
        const messages = (
          await eventually(
            () => req(route + "/message"),
            (v) => v.data[0]?.type === "idle",
          )
        ).data
        expect(messages[0].outcome).toBe("succeeded")
        expect(messages[1].content[0].text).toBe("Continued")
        const sent = bodies.find((t) => JSON.parse(t).tools)
        for (const text of ["Old question", "Old answer", "New turn", "old output"]) expect(sent).toContain(text)
        expect((await req(route + "/permission")).data).toEqual([])
        expect((await req(route + "/fork", {})).data.id).not.toBe("ses_alpha")
      } finally {
        await engine.stop()
      }
      expect(await importHistory(source, opts)).toBeUndefined()
      const second = await startEngine(opts)
      try {
        expect((await api(second)(route + "/message")).data[1].content[0].text).toBe("Continued")
        expect(await Bun.file(source).bytes()).toEqual(before)
      } finally {
        await second.stop()
      }
    }),
  60000,
)

test.skipIf(!executable)(
  "reopens the same window scope; never uses a different process on the old port",
  async () =>
    fixture(async ({ root }) => {
      const opts = { root, models, executable: executable!, restoreWindow: true, send: async () => response("test") }
      const one = await startEngine(opts)
      await one.stop()
      const two = await startEngine(opts)
      try {
        expect(two.url).toBe(one.url)
        expect(two.password === one.password).toBe(false)
      } finally {
        await two.stop()
      }
      let hits = 0
      const taken = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(new URL(one.url).port),
        fetch() {
          hits++
          return new Response("not our server")
        },
      })
      try {
        const three = await startEngine(opts)
        try {
          expect(three.url).not.toBe(one.url)
          expect(hits).toBe(0)
        } finally {
          await three.stop()
        }
      } finally {
        await taken.stop(true)
      }
    }),
  60000,
)

test.skipIf(!executable)(
  "the preview can quit after cancelling a streamed HTTP response mid-answer",
  async () => {
    let cancelled = false
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        const body = new ReadableStream<Uint8Array>({
          start(writer) {
            writer.enqueue(new TextEncoder().encode("data: partial\n\n"))
            request.signal.addEventListener(
              "abort",
              () => {
                cancelled = true
              },
              { once: true },
            )
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const server = gateway(models, (_, signal) => fetch("http://127.0.0.1:" + upstream.port, { signal }))
    try {
      const res = await fetch(server.baseURL + "/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + server.key },
        body: JSON.stringify({ model: model.id, messages: [] }),
      })
      const reader = res.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("partial")
      await reader.cancel()
      expect(await eventually(async () => cancelled, Boolean)).toBe(true)
    } finally {
      await Promise.all([server.listener.stop(true), upstream.stop(true)])
    }
  },
  15000,
)

test.skipIf(!executable)(
  "Stop reaches the in-flight generation without replaying a turn",
  async () =>
    fixture(async ({ root, project }) => {
      let calls = 0
      let cancelled = false
      const send: Generate = async (body, signal) => {
        if (!JSON.parse(body).tools) return response("Title")
        calls++
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error("Stop ignored")), 12000)
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer)
              cancelled = true
              reject(signal.reason)
            },
            { once: true },
          )
        })
      }
      const engine = await startEngine({ root, executable: executable!, models, send })
      try {
        const request = api(engine)
        const { data } = await request("session", { title: "Cancellation", model, location: { directory: project } })
        const route = "session/" + data.id
        await request(route + "/prompt", { text: "Try stopping" })
        await eventually(
          async () => calls,
          (x) => x > 0,
        )
        await request(route + "/interrupt", undefined, "POST")
        expect(await eventually(async () => cancelled, Boolean)).toBe(true)
        expect(calls).toBe(1)
        expect((await request(route + "/inbox")).data).toEqual([])
      } finally {
        await engine.stop()
      }
    }),
  40000,
)

test.skipIf(!executable)(
  "first import keeps two branches of the same chat and a newer stable-only continuation",
  async () =>
    fixture(async ({ parent, root, project }) => {
      const primary = path.join(parent, "early.db")
      const stable = path.join(parent, "stable.db")
      seed(primary, project)
      seed(stable, project)
      const db = new Database(stable, { readwrite: true })
      try {
        const last = db.query("INSERT INTO session_message VALUES(?,?,'user',2,1100,1100,?)")
        const question = JSON.stringify({ time: { created: 1100 }, text: "New stable question", files: [], agents: [] })
        db.query("UPDATE part SET data=? WHERE id='prt_1'").run(
          JSON.stringify({ type: "text", text: "Edited in stable" }),
        )
        last.run("msg_4", "ses_alpha", question)
        last.run("msg_5", "ses_beta", question)
        db.query(
          "INSERT INTO session SELECT 'ses_fresh',null,project_id,'Stable only',agent,directory,model,time_created,time_updated,null,null FROM session WHERE id='ses_alpha'",
        ).run()
      } finally {
        db.close()
      }
      const originals = await Promise.all([primary, stable].map((p) => Bun.file(p).bytes()))
      let calls = 0
      const opts = {
        root,
        models,
        executable: executable!,
        send: async () => {
          calls++
          return response("Unexpected")
        },
      }
      expect(await importHistory(primary, opts, stable)).toEqual({ sessions: 4, messages: 8 })
      expect(await importHistory(primary, opts, stable)).toBeUndefined()
      const engine = await startEngine(opts)
      try {
        const req = api(engine)
        const sibling = (await req("session")).data.find(
          (s: { title: string }) => s.title === "Old conversation (Stable)",
        )
        expect(sibling.id).not.toBe("ses_alpha")
        const turns = async (id: string) => (await req("session/" + id + "/message?order=asc")).data
        expect((await turns("ses_alpha"))[0].text).toBe("Old question")
        expect((await turns(sibling.id))[0].text).toBe("Edited in stable")
        expect((await turns("ses_beta"))[0].text).toBe("New stable question")
        expect((await req("session/ses_fresh")).data.title).toBe("Stable only")
        expect(calls).toBe(0)
        expect(await Promise.all([primary, stable].map((p) => Bun.file(p).bytes()))).toEqual(originals)
      } finally {
        await engine.stop()
      }
    }),
  50000,
)
