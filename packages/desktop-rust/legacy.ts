import { Database } from "bun:sqlite"

// A display index for V1-only chats in the private copy, never an event replay.
// Keep the original parts (including attachments and tool outputs) verbatim.
export function projectLegacy(copy: string) {
  const db = new Database(copy, { readwrite: true })
  try {
    const sessions = db
      .query(
        `SELECT DISTINCT session_id FROM message m
      WHERE NOT EXISTS (SELECT 1 FROM session_message s WHERE s.session_id=m.session_id)`,
      )
      .values()
    if (!sessions.length) return
    const messages = db.query(
      "SELECT id, time_created, time_updated, data FROM message WHERE session_id=? ORDER BY time_created,id",
    )
    const parts = db.query("SELECT data FROM part WHERE session_id=? AND message_id=? ORDER BY id")
    const add = db.query(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?)",
    )
    db.transaction(() => {
      for (const [session] of sessions) {
        const rows = messages.values(session)
        // Imported messages precede every durable V2 event, including sequence zero.
        let seq = -rows.length
        for (const [id, created, updated, json] of rows) {
          const message = JSON.parse(String(json))
          const text = parts
            .values(session, id)
            .flatMap(([raw]) => {
              const part = JSON.parse(String(raw))
              if (part.type === "text" && !part.ignored && !part.synthetic) return [part.text]
              if (part.type === "file") return ["[Attachment: " + (part.filename || part.mime || "file") + "]"]
              if (part.type === "tool")
                return ["[Tool: " + part.tool + " — " + (part.state?.status ?? "recorded") + "]"]
              return []
            })
            .join("\n")
          const time = { created }
          const user = message.role === "user"
          const data = user
            ? { time, text, files: [], agents: [] }
            : {
                time: { created, completed: updated },
                agent: message.agent ?? "build",
                model: { id: message.modelID ?? "legacy", providerID: message.providerID ?? "bharatcode" },
                content: [{ id: "text-" + id, type: "text", text }],
              }
          add.run(id, session, user ? "user" : "assistant", seq++, created, updated, JSON.stringify(data))
        }
      }
    })()
  } finally {
    db.close()
  }
}
