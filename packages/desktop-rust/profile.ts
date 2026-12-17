import { Database } from "bun:sqlite"
import { projectLegacy } from "./legacy"
import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises"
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
  const copy = new Database(database, { readonly: true })
  try {
    if (copy.query("PRAGMA quick_check").values()[0]?.[0] !== "ok") throw new Error("Invalid preview database")
    copy.query("SELECT id,worktree FROM project LIMIT 0").all()
    copy.query("SELECT id,project_id,directory FROM session LIMIT 0").all()
    copy.query("SELECT id,session_id,data FROM session_message LIMIT 0").all()
  } finally {
    copy.close()
  }
  projectLegacy(database)
  return { root, database }
}
