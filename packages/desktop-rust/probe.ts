import { bridge } from "./bridge"
import { isolated } from "./environment"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"

const root = process.env.OPENCODE_TEST_HOME
assert(root && path.basename(root).startsWith("bc-rust-test-"))
const { Path } = await import("../core/src/global")
assert(Path.auth.startsWith(root + path.sep))
const before = await readFile(Path.auth)
const auth = await import("../opencode/src/auth")
const { Effect } = await import(Bun.resolveSync("effect", path.join(import.meta.dir, "../core")))
if (process.argv[2] === "--init") {
  const db = await import("../core/src/database/database")
  await Effect.runPromise(db.Service.pipe(Effect.provide(db.layerFromPath(Path.database))))
  process.exit(0)
}
const saved = await Effect.runPromise(
  Effect.flatMap(auth.Service, (a: import("../opencode/src/auth").Interface) => a.get("bharatcode")).pipe(
    Effect.provide(auth.defaultLayer),
  ),
)
assert(saved?.type === "oauth" && saved.access === "fixture-access")
const { path: dbPath } = await import("../core/src/database/database")
assert.equal(dbPath(), process.env.OPENCODE_DB)
const seen = new Set<string>()
let smoke = false
const { listener, url, password } = await bridge(true, (req, res) => {
  if (smoke)
    seen.add(
      req.method +
        " " +
        new URL(req.url).pathname +
        " " +
        res.status +
        " " +
        res.headers.get("content-type")?.split(";")[0],
    )
})
const headers = { authorization: "Basic " + btoa("opencode:" + password) }
try {
  assert.equal((await fetch(url + "/api/session")).status, 401)
  assert.equal((await fetch(url + "/api/info", { headers: { ...headers, origin: "https://example.org" } })).status, 401)
  assert.equal((await fetch(url + "/auth", { headers })).status, 404)
  assert.equal((await fetch(url + "/api/session/ses_fixture", { headers, method: "DELETE" })).status, 403)
  assert.equal((await fetch(url + "/api/experimental/location/scratch", { headers, method: "POST" })).status, 403)
  const projects = await (await fetch(url + "/api/project", { headers })).json()
  assert(projects.data.some((p: { id: string; worktree: string }) => p.id === "prj_fixture" && p.worktree === root))
  const worktrees = await (await fetch(url + "/api/worktree?projectID=prj_fixture", { headers })).json()
  assert.equal(worktrees.data[0].directory, path.join(root, "wt"))
  assert.equal((await fetch(url + "/api/config", { headers })).status, 404)
  for (const [route, needle] of [
    ["/api/info", "1.15.52"],
    ["/api/session", "Unfinished work"],
    ["/api/session/ses_fixture/message", "resume me"],
    ["/api/session/ses_legacy/message", "historical question"],
  ]) {
    const res = await fetch(url + route, { headers, signal: AbortSignal.timeout(8000) })
    const body = await res.text()
    if (!res.ok || !body.includes(needle)) throw new Error(route + " " + res.status + " " + body.slice(0, 300))
    assert(!body.includes("fixture-access"))
    if (route.includes("ses_legacy")) assert(body.includes("historical answer"))
  }
  if (process.env.BC_NATIVE_TEST) {
    smoke = true
    const app = Bun.spawn([process.env.BC_NATIVE_TEST, "--server", url], {
      env: {
        ...isolated(root),
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_NO_LOCAL_SERVER: "1",
        // Headless Mac runners may lack a Metal device. Test only; never
        // override renderer selection in the distributed application.
        ...(process.platform === "darwin" && process.env.CI ? { RUNE_CPU_FIRST: "only" } : {}),
      },
      cwd: root,
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      await Promise.race([Bun.sleep(9500), app.exited])
      console.log([...seen].slice(0, 25))
      assert.equal(app.exitCode, null)
      for (const route of [
        "project",
        "session",
        "session/ses_fixture/message",
        "session/ses_legacy/message",
        "model",
        "worktree",
      ]) {
        assert(seen.has("GET /api/" + route + " 200 application/json"), route)
      }
    } finally {
      if (app.exitCode === null) app.kill()
      await app.exited
    }
  }
  assert.deepEqual(await readFile(Path.auth), before)
} finally {
  await listener.stop(true)
}
process.exit(0)
