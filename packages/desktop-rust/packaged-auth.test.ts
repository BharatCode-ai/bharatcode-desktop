import { test, expect } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isolated } from "./environment"
import { desktop, privateRoot } from "./profile"

const exe = process.env.BC_PACKAGED_TEST
test.skipIf(!exe)(
  "packaged OAuth callback saves a renewable login and survives a new process",
  async () => {
    const temp = await mkdtemp(path.join(await realpath(tmpdir()), "bc-package-test-"))
    const root = await privateRoot(temp)
    const calls: string[] = []
    const token = "fake." + "A".repeat(2600)
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const route = new URL(req.url).pathname
        calls.push(route)
        if (route === "/auth/v1/oauth/token") {
          return Response.json({
            access_token: token,
            refresh_token: "fake-refresh",
            expires_in: 3600,
            token_type: "bearer",
          })
        }
        if (route === "/auth/v1/oauth/userinfo" && req.headers.get("authorization") === "Bearer " + token)
          return Response.json({ sub: "user-test", email: "user@example.invalid" })
        // Stop before opening any native window.
        return new Response(null, { status: 403 })
      },
    })
    const origin = "http://127.0.0.1:" + mock.port
    const env = { ...isolated(root), BHARATCODE_AUTH_URL: origin, BHARATCODE_API_BASE_URL: origin }
    try {
      let browser = 0
      for (const run of ["first", "resume", "cancel", "preserved", "replace", "restart"]) {
        const switching = run === "cancel" || run === "replace"
        const child = Bun.spawn([exe!, "--service", exe!, switching ? "switch" : "preview"], {
          cwd: root,
          env,
          timeout: 50000,
          stdout: "pipe",
          stderr: "pipe",
          ipc(value) {
            browser++
            const url = new URL(value.authorize)
            expect(url.origin).toBe(origin)
            expect(url.searchParams.get("prompt")).toBe(switching ? "select_account" : null)
            const callback = new URL(url.searchParams.get("redirect_uri")!)
            expect(callback.href).toBe("http://127.0.0.1:27182/callback")
            if (run === "cancel") callback.searchParams.set("error", "access_denied")
            else callback.searchParams.set("code", "fake-code")
            callback.searchParams.set("state", url.searchParams.get("state")!)
            // On Windows the old bundled runtime counted time spent in
            // the browser against a later 15 s credential-helper timeout.
            // Keep the callback inside the real three-minute login window.
            void Bun.sleep(run === "first" && process.platform === "win32" ? 16_000 : 0).then(() => fetch(callback))
          },
        })
        const [status, output, errors] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect(status).toBe(1)
        expect(output.includes("sign-in saved")).toBe(run === "first" || run === "replace")
        expect(output + errors).not.toContain(token)
        expect(await Bun.file(desktop(root, env).auth).exists()).toBe(true)
        if (run === "cancel") {
          expect(calls).toEqual([])
          expect(browser).toBe(2)
          continue
        }
        expect(errors).toContain("Cannot load BharatCode models")
        expect(calls.at(-1)).toBe("/api/model/v1/models")
        expect(browser).toBe(run === "preserved" ? 2 : run === "replace" || run === "restart" ? 3 : 1)
        expect(calls.filter((x) => x.endsWith("/userinfo")).length).toBe(1)
        calls.length = 0
      }
    } finally {
      await mock.stop(true)
      await rm(temp, { recursive: true, force: true })
    }
  },
  110000,
)
