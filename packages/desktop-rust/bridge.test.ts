import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { windowsCredentialStore } from "../core/src/util/windows-credential-store"
import { desktop, snapshot } from "./profile"
import { isolated } from "./environment"

test("saved OAuth + 1.15.52 history through private Desktop API", async () => {
  const home = await mkdtemp(path.join(await realpath(tmpdir()), "bc-rust-test-"))
  try {
    const env = isolated(home)
    const source = desktop(home, env)
    if (process.platform !== "win32") await mkdir(source.data, { recursive: true, mode: 0o700 })
    const auth = JSON.stringify({
      bharatcode: { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 4102444800000 },
    })
    if (process.platform === "win32") {
      const store = windowsCredentialStore(source.auth)
      store.prepareParent()
      store.publish(auth)
    } else await writeFile(source.auth, auth, { mode: 0o600 })
    const probe = path.join(import.meta.dir, "probe.ts")
    const init = Bun.spawn([process.execPath, probe, "--init"], { cwd: home, env, stderr: "inherit", timeout: 15000 })
    expect(await init.exited).toBe(0)
    const db = new Database(source.database, { readwrite: true })
    try {
      db.exec(`
      INSERT INTO project(id,worktree,time_created,time_updated,sandboxes) VALUES ('prj_fixture','checkout',1,1,'[]');
      INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated)
        VALUES ('ses_fixture','prj_fixture','fixture','checkout','Unfinished work','1.15.52',1,1);
      INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data)
        VALUES ('msg_fixture','ses_fixture','user',1,1,1,'{"text":"resume me","time":{"created":1},"files":[],"agents":[]}');
      INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated)
        VALUES ('ses_legacy','prj_fixture','legacy','checkout','Old chat','1.15.46',2,2);
      INSERT INTO message(id,session_id,time_created,time_updated,data)
        VALUES ('msg_old','ses_legacy',2,2,'{"role":"user","time":{"created":2},"agent":"build","model":{"modelID":"legacy","providerID":"bharatcode"}}');
      INSERT INTO part(id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prt_old','msg_old','ses_legacy',2,2,'{"type":"text","text":"historical question"}');
    `)
      db.exec(`
      INSERT INTO message(id,session_id,time_created,time_updated,data)
        VALUES ('msg_answer','ses_legacy',3,3,'{"role":"assistant","agent":"build","modelID":"legacy","providerID":"bharatcode"}');
      INSERT INTO part(id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prt_answer','msg_answer','ses_legacy',3,3,'{"type":"text","text":"historical answer"}');
    `)
      db.query("UPDATE session SET directory = ?").run(home)
      db.query("UPDATE project SET worktree = ?").run(home)
      db.query(
        "INSERT INTO project_directory(project_id,directory,type,time_created) VALUES('prj_fixture',?,'git_worktree',1)",
      ).run(path.join(home, "wt"))
    } finally {
      db.close()
    }
    const copy = await snapshot(source.database, home)
    const child = Bun.spawn([process.execPath, probe], {
      cwd: home,
      env: isolated(home, copy.database),
      stderr: "inherit",
      stdout: "inherit",
      timeout: 40000,
    })
    expect(await child.exited).toBe(0)
    const conversation = Bun.spawn([process.execPath, path.join(import.meta.dir, "conversation.ts")], {
      cwd: home,
      env: isolated(copy.root, copy.database),
      stderr: "inherit",
      stdout: "inherit",
      timeout: 45000,
    })
    expect(await conversation.exited).toBe(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 100000)
