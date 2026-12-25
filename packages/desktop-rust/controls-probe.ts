// Run only inside the disposable test profile. No real issuer, speakers,
// microphone, personal credentials, extension or external MCP is involved.
import { strict as assert } from "node:assert"
import path from "node:path"
import { engineDirectory, startEngine } from "./engine"
import { catalog } from "./gateway"
import { diagnostics, integrations, preferences } from "./preferences"
import { Path } from "../core/src/global"

const home = process.env.OPENCODE_TEST_HOME
assert(home && path.basename(home).startsWith("bc-full-"))
assert(Path.auth.startsWith(home + path.sep))
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.BHARATCODE_AUTH_URL ?? ""))
assert.equal(process.env.BHARATCODE_API_BASE_URL, process.env.BHARATCODE_AUTH_URL)
const root = await engineDirectory(home)
const overlay = await integrations(root, Path.data)
assert.equal(overlay.skills.length, 1)
assert.deepEqual(overlay.mcp, {})
const models = await catalog()
assert.deepEqual(
  models.map((m) => m.id),
  ["coding-test"],
)
const log = diagnostics()
const engine = await startEngine({
  root,
  models,
  executable: process.env.BC_ENGINE_TEST!,
  integrations: overlay,
  record: log.record,
})
try {
  const control = await preferences(root, Path.data, engine, log)
  try {
    const origin = "http://127.0.0.1:" + control.env.BC_PREFERENCES_PORT
    const auth = "Bearer " + control.env.BC_PREFERENCES_KEY
    const call = async (action: string) => {
      const reply = await fetch(origin + "/preferences", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ action }),
      })
      assert.equal(reply.status, 200)
      assert.equal(reply.headers.get("cache-control"), "no-store")
      return reply.json()
    }
    assert.equal((await fetch(origin + "/preferences", { method: "POST" })).status, 401)
    assert.equal(
      (
        await fetch(origin + "/preferences", {
          method: "POST",
          headers: { authorization: auth, origin: "https://example.org" },
        })
      ).status,
      401,
    )
    const status = await call("status")
    assert(status.signed)
    assert(status.account.endsWith("preview@example.invalid"))
    assert((await call("marketplace")).marketplace.some((x: { id: string }) => x.id === "github"))
    await call("install:github")
    await call("enable:github")
    assert(Object.keys((await integrations(root, Path.data)).mcp).length === 1)
    await call("uninstall:github")
    assert.deepEqual((await integrations(root, Path.data)).mcp, {})
    await call("disable:superpowers-obra")
    assert.equal((await integrations(root, Path.data)).skills.length, 0)
    await call("enable:superpowers-obra")
    assert.equal((await integrations(root, Path.data)).skills.length, 1)
    const dictate = (body: Buffer) =>
      fetch(origin + "/dictation", {
        method: "POST",
        headers: { authorization: auth, "content-type": "audio/wav" },
        body: new Uint8Array(body),
      })
    assert.equal((await dictate(Buffer.alloc(45))).status, 400)
    const wav = Buffer.alloc(44 + 3200)
    wav.write("RIFF", 0)
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write("WAVEfmt ", 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24)
    wav.writeUInt32LE(32000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write("data", 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    const text = await dictate(wav)
    assert.equal(text.status, 200)
    assert.equal(await text.text(), "Test transcript")
    assert.equal((await call("logout")).signed, false)
    const report = JSON.stringify(await call("diagnostics"))
    for (const sensitive of [
      "preview@example.invalid",
      home,
      "Test transcript",
      "fixture-access",
      control.env.BC_PREFERENCES_KEY,
    ])
      assert(!report.includes(sensitive))
    assert(report.includes("ready"))
    assert(report.includes("auth"))
  } finally {
    await control.listener.stop(true)
  }
} finally {
  await engine.stop()
}
process.exit(0)
