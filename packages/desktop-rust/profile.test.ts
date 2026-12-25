import { Database } from "bun:sqlite"
import { test, expect } from "bun:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { desktop, snapshot, persistent, reconcile } from "./profile"

test("resolve only shipped Desktop profiles across platforms", () => {
  for (const [os, home, data] of [
    ["win32", "C:/fixture", "C:/fixture/AppData/Local/BharatCode Beta/Data"],
    ["linux", "/fixture", "/fixture/.local/share/BharatCode Beta"],
    ["darwin", "/fixture", "/fixture/Library/Application Support/BharatCode Beta"],
  ] as const) {
    const profile = desktop(home, {}, os)
    expect(profile.database.replaceAll("\\", "/")).toBe(data + "/bharatcode.db")
    expect(profile.auth.replaceAll("\\", "/")).toBe(data + "/auth.json")
  }
})

test("first launch accepts missing history but never replaces an invalid preview profile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bc-rust-empty-"))
  try {
    const missing = path.join(dir, "missing.db")
    const root = await persistent(missing, path.join(dir, "new"))
    expect(await persistent(missing, path.join(dir, "new"))).toBe(root)
    const existing = path.join(dir, "desktop-v1")
    await writeFile(existing, "do not replace")
    await expect(persistent(missing, dir)).rejects.toThrow("Unsafe preview profile")
    expect(await readFile(existing, "utf8")).toBe("do not replace")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test("copy committed WAL state without touching source, OAuth store or previous preview", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bc-rust-"))
  const file = path.join(dir, "bharatcode.db")
  const db = new Database(file, { create: true })
  try {
    await writeFile(path.join(dir, "auth.json"), "sentinel")
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE project(id, worktree);
      CREATE TABLE session(id, project_id, directory);
      CREATE TABLE session_message(id, session_id, data);
      CREATE TABLE message(id,session_id,time_created,time_updated,data);
      CREATE TABLE part(id,session_id,message_id,data);
      CREATE TABLE credential(value);
      INSERT INTO credential VALUES ('private');
      CREATE TABLE session_input(promoted_seq);
      INSERT INTO session_input VALUES (NULL),(10);
      INSERT INTO project VALUES ('p', 'प्रोजेक्ट');
      INSERT INTO session VALUES ('s','p','path');
      INSERT INTO session_message VALUES ('m','s','keep this');
      BEGIN;
      INSERT INTO session_message VALUES ('uncommitted','s','exclude this');
    `)
    const first = await snapshot(file, path.join(dir, "runs"))
    const copy = new Database(first.database)
    try {
      expect(copy.query("SELECT * FROM credential").values()).toEqual([])
      expect(copy.query("SELECT * FROM session_input").values()).toEqual([[10]])
      expect(
        copy
          .query(
            "SELECT worktree,data FROM project p JOIN session s ON p.id=s.project_id JOIN session_message m ON m.session_id=s.id",
          )
          .values(),
      ).toEqual([["प्रोजेक्ट", "keep this"]])
      copy.exec("DELETE FROM session_message")
    } finally {
      copy.close()
    }
    db.exec("ROLLBACK")
    expect(db.query("SELECT data FROM session_message").values()).toEqual([["keep this"]])
    expect(await readFile(path.join(dir, "auth.json"), "utf8")).toBe("sentinel")
    expect(await readdir(first.root)).not.toContain("auth.json")
    expect((await snapshot(file, path.join(dir, "runs"))).root).not.toBe(first.root)
    const parent = path.join(dir, "persistent")
    const root = await persistent(file, parent)
    const profile = path.join(root, "bharatcode.db")
    const saved = new Database(profile)
    try {
      saved.exec(`ALTER TABLE session ADD COLUMN model;
        UPDATE session SET model='{"providerID":"bharatcode","id":"old"}';
        INSERT INTO session VALUES ('s2','p','path','{"providerID":"bharatcode","id":"current","variant":"old"}');
        INSERT INTO session_message VALUES ('m2','s','new answer');`)
    } finally {
      saved.close()
    }
    reconcile(profile, [{ providerID: "bharatcode", id: "current" }])
    expect(await persistent(file, parent)).toBe(root)
    const next = new Database(profile, { readonly: true })
    try {
      expect(next.query<{ model: string | null }, []>("SELECT model FROM session ORDER BY id").all()).toEqual([
        { model: null },
        { model: '{"providerID":"bharatcode","id":"current"}' },
      ])
      expect(next.query("SELECT data FROM session_message WHERE id='m2'").values()).toEqual([["new answer"]])
    } finally {
      next.close()
    }
    expect(db.query("SELECT * FROM credential").values()).toEqual([["private"]])
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
