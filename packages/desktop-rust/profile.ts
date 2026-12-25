import { Database } from "bun:sqlite"
import { projectLegacy } from "./legacy"
import { lstat, mkdir, mkdtemp, realpath, rename } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { StoragePaths } from "../core/src/storage-paths"
import { windowsCredentialStore } from "../core/src/util/windows-credential-store"

// Use the shipped resolver, including the beta directory retained by stable.
// Never import CLI state, move a live database, or duplicate a refresh token.
export function desktop(home = homedir(), env = process.env, platform: string = process.platform) {
  return StoragePaths.resolve({
    platform,
    home,
    temp: tmpdir(),
    channel: "prod",
    env: { ...env, OPENCODE_CLIENT: "desktop" },
  })
}

export async function privateRoot(parent: string) {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("Unsafe preview root")
  const run = await mkdtemp(path.join(await realpath(parent), "preview-"))
  if (process.platform !== "win32") return run
  // The credential helper only applies the private ACL when it creates the directory.
  const root = path.join(run, "private")
  windowsCredentialStore(path.join(root, "auth.json")).prepareParent()
  return root
}

export async function snapshot(source: string, parent: string) {
  const stat = await lstat(source)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Expected a regular Desktop database")
  const root = await privateRoot(parent)
  const database = path.join(root, "bharatcode.db")
  const db = new Database(source, { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout=3000")
    // SQLite captures a consistent snapshot including committed WAL frames.
    db.query("VACUUM INTO ?").run(database)
  } finally {
    db.close()
  }
  const copy = new Database(database, { readwrite: true })
  try {
    if (copy.query("PRAGMA quick_check").values()[0]?.[0] !== "ok") throw new Error("Invalid preview database")
    copy.query("SELECT id,worktree FROM project LIMIT 0").all()
    copy.query("SELECT id,project_id,directory FROM session LIMIT 0").all()
    copy.query("SELECT id,session_id,data FROM session_message LIMIT 0").all()
    // Leave stable credentials, grants, and unsent inputs behind. New prompts
    // must not wake queues copied from another process.
    copy.exec("PRAGMA secure_delete=ON")
    const exists = copy.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    copy.transaction(() => {
      for (const table of [
        "account_state",
        "account",
        "control_account",
        "credential",
        "permission",
        "session_share",
      ]) {
        if (exists.get(table)) copy.exec("DELETE FROM " + table)
      }
      if (exists.get("session_input")) copy.exec("DELETE FROM session_input WHERE promoted_seq IS NULL")
      if (copy.query("SELECT 1 FROM pragma_table_info('session') WHERE name='permission'").get())
        copy.exec("UPDATE session SET permission=NULL,share_url=NULL")
    })()
  } finally {
    copy.close()
  }
  projectLegacy(database)
  return { root, database }
}

export type Choice = { providerID: string; id: string; variants?: { id: string }[] }

export function reconcile(database: string, models: Choice[]) {
  const db = new Database(database, { readwrite: true })
  try {
    const update = db.query("UPDATE session SET model=? WHERE id=?")
    db.transaction(() => {
      for (const [id, json] of db.query("SELECT id,model FROM session WHERE model IS NOT NULL").values()) {
        const saved = JSON.parse(String(json))
        const model = models.find((m) => m.providerID === saved?.providerID && m.id === saved?.id)
        if (!model) update.run(null, id)
        else if (saved.variant && saved.variant !== "default" && !model.variants?.some((v) => v.id === saved.variant))
          update.run(JSON.stringify({ providerID: model.providerID, id: model.id }), id)
      }
    })()
  } finally {
    db.close()
  }
}

// Treat only a missing file as a first launch. Permission or disk errors
// must not silently turn an existing profile into an empty one.
function inspect(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
}

// Publish the entire profile only after a successful import. Never overwrite
// preview conversations with a fresh copy on a later launch.
export async function persistent(source: string, parent: string) {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("Unsafe preview root")
  const root = path.join(await realpath(parent), "desktop-v1")
  const stat = await inspect(root)
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe preview profile")
    return root
  }
  const staged = (await inspect(source)) ? (await snapshot(source, parent)).root : await privateRoot(parent)
  await rename(staged, root)
  return root
}
