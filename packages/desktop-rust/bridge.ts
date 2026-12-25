import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { lstat, mkdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { Database } from "bun:sqlite"
import path from "node:path"
import { displayError, nativeEvents } from "./events"

// Rune identifies projectless chats by the final opencode/scratch/<uuid>
// components. Never accept a destination from the client or write to stable.
async function scratch() {
  let directory = await realpath(path.dirname(process.env.OPENCODE_DB!))
  for (const name of ["opencode", "scratch"]) {
    directory = path.join(directory, name)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe preview scratch directory")
  }
  directory = path.join(directory, randomUUID())
  await mkdir(directory, { mode: 0o700 })
  return Response.json({ directory })
}

function inbox(sessionID: string) {
  const db = new Database(process.env.OPENCODE_DB!, { readonly: true })
  try {
    const rows = db
      .query(
        "SELECT id, prompt, delivery FROM session_input WHERE session_id=? AND promoted_seq IS NULL ORDER BY admitted_seq",
      )
      .all(sessionID) as { id: string; prompt: string; delivery: string }[]
    return rows.map(({ id, prompt, delivery }) => ({ id, type: "user", payload: JSON.parse(prompt), delivery }))
  } finally {
    db.close()
  }
}

function projects(projectID?: string) {
  const db = new Database(process.env.OPENCODE_DB!, { readonly: true })
  try {
    if (projectID !== undefined) {
      const rows = db
        .query("SELECT directory,strategy FROM project_directory WHERE project_id=? AND type='git_worktree'")
        .all(projectID) as { directory: string; strategy: string | null }[]
      return rows.map((row) => ({ ...row, directory: path.normalize(row.directory) }))
    }
    const rows = db
      .query("SELECT id,worktree,name,vcs,time_created,time_updated,sandboxes FROM project ORDER BY time_updated DESC")
      .all() as {
      id: string
      worktree: string
      name: string | null
      vcs: string | null
      time_created: number
      time_updated: number
      sandboxes: string
    }[]
    return rows
      .filter((p) => p.id !== "global" && path.isAbsolute(p.worktree))
      .map((p) => ({
        id: p.id,
        worktree: path.normalize(p.worktree),
        name: p.name ?? undefined,
        vcs: p.vcs ?? undefined,
        time: { created: p.time_created, updated: p.time_updated },
        sandboxes: JSON.parse(p.sandboxes),
      }))
  } finally {
    db.close()
  }
}

// Keep the transport credential in memory. It is not a BharatCode OAuth token.
export async function bridge(historyOnly = false, observe?: (req: Request, res: Response) => void) {
  if (!process.env.OPENCODE_DB || !path.isAbsolute(process.env.OPENCODE_DB))
    throw new Error("Preview database required")
  const { Default } = await import("../opencode/src/server/server")
  const { app } = Default()
  const interrupts = new EventTarget()
  async function active() {
    const res = await app.request("/api/session/active")
    if (!res.ok) throw new Error("Could not check running sessions")
    return (await res.json()).data as Record<string, unknown>
  }
  const password = randomBytes(32).toString("hex")
  const expected = Buffer.from("Basic " + Buffer.from("opencode:" + password).toString("base64"))
  async function route(req: Request, port: number) {
    const auth = Buffer.from(req.headers.get("authorization") ?? "")
    if (
      req.headers.get("host") !== "127.0.0.1:" + port ||
      req.headers.has("origin") ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      return new Response(null, { status: 401 })
    }
    const url = new URL(req.url)
    if (!url.pathname.startsWith("/api/")) return new Response(null, { status: 404 })
    if (historyOnly && req.method !== "GET") return new Response("Read-only history preview", { status: 403 })
    req.headers.delete("authorization")
    if (req.method === "POST" && url.pathname === "/api/experimental/location/scratch") return scratch()
    if (req.method === "POST" && url.pathname === "/api/rpc/opencode.goal/get") return Response.json({ output: null }) // No goal automation in this preview.
    const queued = /^\/api\/session\/([^/]+)\/inbox$/.exec(url.pathname)
    if (queued && req.method === "GET") return Response.json({ data: inbox(queued[1]) })
    if (req.method === "GET" && url.pathname === "/api/info") {
      const health = await app.request("/api/health")
      if (!health.ok) return new Response(null, { status: 503 })
      return Response.json({ version: "1.15.52", pid: process.pid, urls: [url.origin], paths: { tmp: tmpdir() } })
    }
    if (req.method === "GET" && ["/api/project", "/api/worktree"].includes(url.pathname)) {
      const health = await app.request("/api/health")
      if (!health.ok) return new Response(null, { status: 503 })
      return Response.json({
        data: projects(url.pathname === "/api/project" ? undefined : (url.searchParams.get("projectID") ?? "")),
      })
    }
    // Unsupported V2 endpoints otherwise fall through to the web UI (HTML 200).
    if (!/^\/api\/(session|location|model|agent|command|provider|event|health)(\/|$)/.test(url.pathname)) {
      return Response.json({ message: "Not available in BharatCode Rust Preview" }, { status: 404 })
    }
    const history = req.method === "GET" && /^\/api\/session\/[^/]+\/message$/.test(url.pathname)
    // Read the local JSON before any transport encoding. Native clients
    // advertise gzip; the in-process server response is not decoded by fetch.
    if (history) req.headers.delete("accept-encoding")
    const response = await forward(req, url.pathname)
    if (url.pathname === "/api/event" && req.method === "GET" && response.ok && response.body)
      return nativeEvents(response, active, req.signal, interrupts)
    if (history && response.ok && response.headers.get("content-type")?.startsWith("application/json")) {
      const body = await response.json()
      if (Array.isArray(body.data)) {
        for (const message of body.data) {
          if (message.type === "assistant" && message.error) message.error = displayError(message.error)
        }
      }
      const headers = new Headers(response.headers)
      headers.delete("content-length")
      return Response.json(body, { headers, status: response.status })
    }
    const cancel = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname)
    if (cancel && req.method === "POST" && response.ok)
      interrupts.dispatchEvent(new CustomEvent("interrupt", { detail: cancel[1] }))
    if (response.headers.get("content-type")?.startsWith("text/html")) {
      await response.body?.cancel()
      return new Response(null, { status: 404 })
    }
    return response
  }
  async function forward(req: Request, pathname: string) {
    if (req.method !== "POST" || !/^\/api\/session\/[^/]+\/prompt$/.test(pathname)) return app.fetch(req)
    // Rune 2.6 sends a flat prompt. The pinned BC server expects PromptInput
    // nested under prompt; keep the native id for retry deduplication.
    const value = await req.json().catch(() => undefined)
    if (!value || typeof value.text !== "string" || value.skills?.length || value.metadata?.secrets?.length)
      return Response.json(
        { message: "Unsupported preview prompt. Send text without skills or secrets." },
        { status: 400 },
      )
    const { id, delivery, text, files, agents } = value
    const headers = new Headers(req.headers)
    headers.delete("content-length")
    headers.set("content-type", "application/json")
    return app.request(req.url, {
      method: "POST",
      headers,
      signal: req.signal,
      body: JSON.stringify({ id, delivery, prompt: { text, files, agents } }),
    })
  }
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req, server) {
      const res = await route(req, server.port!)
      observe?.(req, res)
      return res
    },
    error() {
      return new Response("Local BharatCode server error", { status: 500 })
    },
  })
  return { listener, password, url: "http://127.0.0.1:" + listener.port }
}
