import path from "node:path"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Database } from "bun:sqlite"
import { lstat, rename, unlink } from "node:fs/promises"
import { startEngine, type EngineOptions, type Engine } from "./engine"
import type { CodingModel } from "./gateway"

type Session = {
  goal?: string | null
  id: string
  parent_id: string | null
  project_id: string
  title: string
  agent: string | null
  directory: string
  model: string | null
  time_created: number
  time_updated: number
  time_archived: number | null
  cost: number | null
  tokens_input: number | null
  tokens_output: number | null
  tokens_reasoning: number | null
  tokens_cache_read: number | null
  tokens_cache_write: number | null
}
type Row = { id: string; type: string; time_created: number; time_updated: number; data: string; legacy: number }
type FilePart = { type: "file"; url: string; mime: string; filename?: string }
type Part =
  | FilePart
  | {
      type: "text" | "reasoning"
      text: string
      synthetic?: boolean
      ignored?: boolean
      time?: { start: number; end?: number }
    }
  | { type: "agent"; name: string }
  | {
      type: "tool"
      tool: string
      callID: string
      state: {
        status: string
        input: unknown
        output?: string
        error?: string
        metadata?: Record<string, unknown>
        attachments?: FilePart[]
        time?: { start: number; end?: number; compacted?: number }
      }
    }

// Imported references must never read a live file or make a network request.
function attachment(file: FilePart) {
  const parsed = /^data:([^,]*),([\s\S]*)$/.exec(file.url)
  if (!parsed) return
  const data = parsed[1].endsWith(";base64")
    ? Buffer.from(parsed[2], "base64").toString("base64")
    : Buffer.from(decodeURIComponent(parsed[2])).toString("base64")
  return { data, mime: file.mime, source: { type: "inline" }, name: file.filename }
}

function tool(part: Extract<Part, { type: "tool" }>, row: Row) {
  const state = part.state
  const completed = state.status === "completed"
  const failed = state.status === "error"
  const time = state.time
  const input = state.input ?? {}
  return {
    type: "tool",
    id: part.callID,
    name: part.tool,
    state: completed
      ? {
          status: "completed",
          input,
          metadata: state.metadata ?? {},
          content:
            time?.compacted !== undefined
              ? [{ type: "text", text: "[Old tool result content cleared]" }]
              : [
                  { type: "text", text: state.output ?? "" },
                  ...(state.attachments ?? []).map((file) => ({
                    type: "file",
                    uri: file.url,
                    mime: file.mime,
                    name: file.filename,
                  })),
                ],
        }
      : {
          status: "error",
          input,
          error: {
            type: failed ? "tool.execution" : "tool.interrupted",
            message: state.error ?? "Interrupted before migration.",
          },
        },
    time: { created: time?.start ?? row.time_created, completed: time?.end ?? row.time_updated },
  }
}

function legacy(row: Row, parts: Part[]) {
  const data = JSON.parse(row.data)
  const time = { created: row.time_created }
  const id = row.id
  if (data.role === "user") {
    const files = parts.flatMap((p) => (p.type === "file" ? (attachment(p) ?? []) : []))
    const agents = parts.flatMap((p) => (p.type === "agent" ? [{ name: p.name }] : []))
    const text = parts
      .flatMap((p) => {
        if (p.type === "text" && !p.ignored && !p.synthetic) return [p.text]
        if (p.type === "file" && !p.url.startsWith("data:")) return ["[Attachment: " + (p.filename ?? p.mime) + "]"]
        return []
      })
      .join("\n\n")
    return { id, time, type: "user", text, files, agents }
  }
  const content = parts
    .map((p) => {
      if (p.type === "text" && !p.ignored) return { type: "text", text: p.text }
      if (p.type === "reasoning")
        return {
          type: "reasoning",
          text: p.text,
          time: { created: p.time?.start ?? time.created, completed: p.time?.end ?? row.time_updated },
        }
      if (p.type === "tool") return tool(p, row)
    })
    .filter(Boolean)
  const finish = ["stop", "length", "tool-calls", "content-filter", "error", "unknown"].includes(data.finish)
    ? data.finish
    : undefined
  return {
    id,
    type: "assistant",
    time: { ...time, completed: row.time_updated },
    agent: data.agent ?? "build",
    model: {
      providerID: data.providerID ?? "bharatcode",
      id: data.modelID ?? "legacy",
      variant: data.variant ?? "default",
    },
    content,
    finish,
    cost: data.cost,
    tokens: data.tokens,
    error: data.error
      ? { type: "unknown", message: data.error.data?.message ?? data.error.name ?? "Previous response failed." }
      : undefined,
  }
}

function projected(row: Row) {
  const data = JSON.parse(row.data)
  if (row.type === "assistant") {
    data.time.completed ??= row.time_updated
    if (data.model) data.model.variant ??= "default"
    for (const part of data.content ?? []) {
      if (part.type !== "tool" || ["completed", "error"].includes(part.state?.status)) continue
      part.state = {
        status: "error",
        input: part.state?.input ?? {},
        error: { type: "tool.interrupted", message: "Interrupted before migration." },
      }
      part.time = { created: part.time?.created ?? row.time_created, completed: row.time_updated }
    }
  }
  if ((row.type === "shell" || row.type === "compaction") && data.status === "running")
    return {
      id: row.id,
      type: "system",
      time: { created: row.time_created },
      text: "Interrupted before migration: " + row.type,
    }
  return { ...data, id: row.id, type: row.type }
}

// Original V1 parts take precedence over the first preview's display-only
// projections. Its own newer V2 turns, including continuations, stay intact.
function reader(source: Database) {
  const rows = source.query<Row, [string, string]>(
    "SELECT id,time_created,time_updated,data,type,0 AS legacy,seq FROM session_message m WHERE session_id=? " +
      "AND NOT EXISTS (SELECT 1 FROM message v WHERE v.id=m.id AND v.session_id=m.session_id) " +
      "UNION ALL SELECT id,time_created,time_updated,data,'' AS type,1 AS legacy,0 AS seq FROM message WHERE session_id=? " +
      "ORDER BY time_created, seq, id",
  )
  const parts = source.query<{ data: string }, [string, string]>(
    "SELECT data FROM part WHERE session_id=? AND message_id=? ORDER BY id",
  )
  return (id: string) =>
    rows.all(id, id).map((row) =>
      row.legacy
        ? legacy(
            row,
            parts.all(id, row.id).map((p) => JSON.parse(p.data)),
          )
        : projected(row),
    )
}

function selection(session: Session, models: CodingModel[]) {
  const saved = session.model ? JSON.parse(session.model) : undefined
  const current = models.find((m) => saved?.providerID === "bharatcode" && m.id === saved.id)
  if (!current) return undefined
  return {
    providerID: "bharatcode",
    id: current.id,
    variant: current.variants?.includes(saved.variant) ? saved.variant : "default",
  }
}

function ordered(sessions: Session[]) {
  const remaining = new Map(sessions.map((s) => [s.id, s]))
  const result: Session[] = []
  function visit(s: Session) {
    if (!remaining.delete(s.id)) return
    const parent = s.parent_id && remaining.get(s.parent_id)
    if (parent) visit(parent)
    result.push(s)
  }
  sessions.forEach(visit)
  return result
}

// Resolve folders with the same identity rules the desktop uses. This also
// retains a named, empty project without ever creating a placeholder chat.
async function restoreProjects(server: Engine, sources: Database[]) {
  const known = new Set<string>()
  for (const source of sources) {
    if (!source.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project'").get()) continue
    const rows = source.query<{ id: string; worktree: string; name?: string }, []>("SELECT * FROM project").all()
    for (const row of rows) {
      const folder = row.worktree && path.normalize(row.worktree)
      if (
        !folder ||
        row.id === "global" ||
        !path.isAbsolute(folder) ||
        folder === path.parse(folder).root ||
        folder.startsWith("\\\\")
      )
        continue
      if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) continue
      const resolved = await server.request("/api/location?location[directory]=" + encodeURIComponent(folder), {
        signal: AbortSignal.timeout(30000),
      })
      if (!resolved.ok) throw new Error("Could not open the preview project.")
      const { project } = await resolved.json()
      if (!project?.id) throw new Error("Could not open the preview project.")
      if (known.has(project.id)) continue
      known.add(project.id)
      if (!row.name?.trim()) continue
      const updated = await server.request("/api/project/" + encodeURIComponent(project.id), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: row.name }),
      })
      if (!updated.ok || (await updated.json()).name !== row.name)
        throw new Error("Could not open the preview project label.")
    }
  }
}

function list(source: Database) {
  return source.query<Session, []>("SELECT * FROM session ORDER BY time_created,id").all()
}

// Read one conversation at a time. When the stable and original preview
// snapshots have independently advanced, keep each coherent branch. Never
// concatenate unrelated turns, even when the two chats share an ID.
function* histories(sources: Database[]) {
  const [primary, stable] = sources
  const read = reader(primary)
  const extra = stable && reader(stable)
  const first = new Map(list(primary).map((s) => [s.id, s]))
  const other = new Map((stable ? list(stable) : []).map((s) => [s.id, s]))
  const replacements = new Map<string, string>()
  for (const session of ordered([...other.values(), ...first.values()])) {
    const original = first.get(session.id)
    const recent = other.get(session.id)
    const previous = original ? read(session.id) : []
    if (!recent || !extra) {
      yield { session, messages: previous }
      continue
    }
    const current = extra(session.id)
    const parent_id = recent.parent_id && (replacements.get(recent.parent_id) ?? recent.parent_id)
    const shared = current
      .slice(0, Math.min(previous.length, current.length))
      .every((m, i) => isDeepStrictEqual(previous[i], m))
    if (!original || (shared && current.length > previous.length)) {
      yield { session: { ...recent, parent_id }, messages: current }
      continue
    }
    yield { session: original, messages: previous }
    if (shared) continue
    const id = "ses_" + randomUUID().replaceAll("-", "")
    replacements.set(session.id, id)
    const ids = new Map(current.map((m) => [m.id, "msg_" + randomUUID().replaceAll("-", "")]))
    const messages = current.map((m) => ({ ...m, id: ids.get(m.id)! }))
    yield { session: { ...recent, id, parent_id, title: recent.title + " (Stable)" }, messages }
  }
}

async function transfer(server: Engine, sources: Database[], models: CodingModel[]) {
  await restoreProjects(server, sources)
  const imported = new Map<string, { updated: number; ids: string[]; goal?: string | null }>()
  for (const { session, messages } of histories(sources)) {
    const location = { directory: path.normalize(session.directory || path.parse(process.cwd()).root) }
    if (!path.isAbsolute(location.directory)) throw new Error("Unsafe preview chat directory")
    const info = {
      id: session.id,
      title: session.title,
      location,
      projectID: session.project_id,
      parentID: session.parent_id && imported.has(session.parent_id) ? session.parent_id : undefined,
      agent: session.agent === "plan" ? "plan" : "build",
      model: selection(session, models),
      cost: session.cost ?? 0,
      tokens: {
        input: session.tokens_input ?? 0,
        output: session.tokens_output ?? 0,
        reasoning: session.tokens_reasoning ?? 0,
        cache: { read: session.tokens_cache_read ?? 0, write: session.tokens_cache_write ?? 0 },
      },
      time: {
        created: session.time_created,
        updated: session.time_updated,
        archived: session.time_archived ?? undefined,
      },
    }
    const response = await server.request("/api/experimental/session/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ info, location, messages }),
      signal: AbortSignal.timeout(120000),
    })
    if (!response.ok || (await response.json()).data.id !== session.id)
      throw new Error(
        "Could not open the preview history. Import failed (HTTP " + response.status + "); the original is untouched.",
      )
    imported.set(session.id, { updated: session.time_updated, ids: messages.map((m) => m.id), goal: session.goal })
  }
  return imported
}

function check(file: string, imported: Awaited<ReturnType<typeof transfer>>) {
  const db = new Database(file, { readwrite: true })
  try {
    if (db.query("PRAGMA quick_check").values()[0]?.[0] !== "ok" || db.query("PRAGMA foreign_key_check").get())
      throw new Error("Could not open the preview database after import.")
    const update = db.query("UPDATE session_v2 SET time_updated=? WHERE id=?")
    // In 2.6.1 the Goal plugin has only a get RPC. Its create command
    // starts execution, so migrate its stored state offline instead.
    const putGoal = db.query("INSERT INTO kv(key,value,time_created,time_updated) VALUES(?,?,?,?)")
    const namespace =
      "plugin:" +
      Array.from("opencode.goal", (c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("") +
      ":session:"
    const message = db.query<{ id: string }, [string]>("SELECT id FROM session_message WHERE session_id=? ORDER BY seq")
    let messages = 0
    db.transaction(() => {
      for (const [id, item] of imported) {
        const rows = message.all(id)
        if (
          update.run(item.updated, id).changes !== 1 ||
          rows.length !== item.ids.length ||
          rows.some((row, i) => row.id !== item.ids[i])
        )
          throw new Error("Could not open the preview history. The copy is incomplete.")
        messages += rows.length
        if (item.goal) {
          const old = JSON.parse(item.goal)
          if (typeof old?.text === "string" && old.text.trim()) {
            const complete = old.status === "completed"
            const state = {
              id: randomUUID(),
              objective: old.text,
              status: complete ? "complete" : "paused",
              reason:
                old.report ??
                (complete
                  ? "Completed in the previous desktop."
                  : "Paused during import. Use /goal resume to continue."),
              rounds: 0,
              maxRounds: 50,
              boot: "import",
              updatedAt: old.updated ?? item.updated,
            }
            putGoal.run(namespace + id, JSON.stringify(state), old.created ?? item.updated, state.updatedAt)
          }
        }
      }
      if (db.query("SELECT 1 FROM session_inbox LIMIT 1").get()) throw new Error("Unsafe preview inbox after import")
    })()
    if (db.query("PRAGMA wal_checkpoint(TRUNCATE)").values()[0]?.[0] !== 0)
      throw new Error("Could not open the preview database after checkpoint.")
    return { sessions: imported.size, messages }
  } finally {
    db.close()
  }
}

async function regular(file: string) {
  const stat = await lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
  if (!stat) return false
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Unsafe preview database")
  return true
}

// Only publish after a full read-back. No prompts, automations, credential
// rows, approvals or suspended work cross the profile boundary.
export async function importHistory(sourceFile: string, options: EngineOptions, newer?: string) {
  const dest = path.join(options.root, "bharatcode.db")
  if (await regular(dest)) return
  const inputs = [sourceFile]
  if (newer && path.isAbsolute(newer) && path.resolve(newer) !== path.resolve(sourceFile)) inputs.push(newer)
  const database = path.join(options.root, "import-" + randomUUID() + ".db")
  const sources: Database[] = []
  try {
    for (const file of inputs) {
      if (!(await regular(file))) continue
      const source = new Database(file, { readonly: true })
      sources.push(source)
      source.exec("PRAGMA busy_timeout=3000; BEGIN")
    }
    if (!sources.length) return
    const engine = await startEngine({ ...options, database, send: async () => new Response(null, { status: 403 }) })
    const imported = await transfer(engine, sources, options.models).finally(() => engine.stop())
    const stats = check(database, imported)
    if (await regular(dest)) throw new Error("Unsafe preview import destination")
    await rename(database, dest)
    return stats
  } finally {
    for (const source of sources) source.close()
    for (const suffix of ["", "-shm", "-wal"]) await unlink(database + suffix).catch(() => {})
  }
}
