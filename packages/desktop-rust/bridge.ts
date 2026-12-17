import { randomBytes, timingSafeEqual } from "node:crypto"
import { tmpdir } from "node:os"
import { Database } from "bun:sqlite"
import path from "node:path"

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
    const response = await app.fetch(req)
    if (response.headers.get("content-type")?.startsWith("text/html")) {
      await response.body?.cancel()
      return new Response(null, { status: 404 })
    }
    return response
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
