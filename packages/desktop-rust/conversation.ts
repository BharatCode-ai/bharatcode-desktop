// Test-only: real account service, V2 session runner and SQLite, local issuer and LLM.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import path from "node:path"
import { bridge } from "./bridge"

const home = process.env.OPENCODE_TEST_HOME
assert(
  home &&
    path.basename(process.cwd()).startsWith("bc-rust-test-") &&
    home.startsWith(process.cwd() + path.sep) &&
    process.env.OPENCODE_DB?.startsWith(home + path.sep),
)
let challenge = ""
let refreshes = 0
const turns: string[] = []
const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const route = new URL(req.url).pathname
    if (route === "/auth/v1/oauth/token") {
      const params = new URLSearchParams(await req.text())
      if (params.get("grant_type") === "refresh_token") {
        assert.equal(params.get("refresh_token"), "test-refresh")
        refreshes++
        return Response.json({
          access_token: "refreshed",
          refresh_token: "rotated",
          expires_in: 3600,
          token_type: "bearer",
        })
      }
      assert.equal(params.get("code"), "test-code")
      assert.equal(createHash("sha256").update(params.get("code_verifier")!).digest("base64url"), challenge)
      return Response.json({
        access_token: "verified-login",
        refresh_token: "test-refresh",
        expires_in: 60,
        token_type: "bearer",
      })
    }
    if (route === "/api/model/v1/models")
      return Response.json({
        object: "list",
        data: [
          {
            id: "test-model",
            display_name: "Test",
            owned_by: "bharatcode",
            modality: "chat",
            endpoint: "/v1/chat/completions",
            protocol: "openai_chat_completions",
            status: "live",
            context_window: 128000,
            max_output_tokens: 4096,
            metadata: { input: ["text"], output: ["text"], toolCalling: true, reasoning: false },
          },
        ],
      })
    if (req.headers.get("authorization") !== (refreshes ? "Bearer refreshed" : "Bearer verified-login"))
      return new Response(null, { status: 401 })
    if (route === "/auth/v1/oauth/userinfo") return Response.json({ sub: "user-test", email: "test@example.invalid" })
    if (route === "/api/model/v1/chat/completions") {
      turns.push(await req.text())
      if (turns.at(-1)?.includes("test expired account")) {
        return Response.json({ error: { code: "subscription_required", message: "obsolete pricing" } }, { status: 402 })
      }
      const chunk = (content: string, finish_reason: string | null) =>
        "data: " +
        JSON.stringify({
          id: "answer",
          model: "test-model",
          object: "chat.completion.chunk",
          created: 123,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }],
        }) +
        "\n\n"
      return new Response(chunk("preview answer", null) + chunk("", "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    }
    return new Response(null, { status: 404 })
  },
})
const origin = "http://127.0.0.1:" + mock.port
process.env.BHARATCODE_AUTH_URL = origin
process.env.BHARATCODE_API_BASE_URL = origin
const { signIn } = await import("./signin")
await signIn((url) => {
  const params = new URL(url).searchParams
  assert.equal(params.get("code_challenge_method"), "S256")
  challenge = params.get("code_challenge")!
  const callback = new URL(params.get("redirect_uri")!)
  assert.equal(callback.href, "http://127.0.0.1:27182/callback")
  callback.searchParams.set("code", "test-code")
  callback.searchParams.set("state", "mismatch")
  void fetch(callback).then(async (res) => {
    assert.equal(res.status, 400)
    callback.searchParams.set("state", params.get("state")!)
    assert.equal((await fetch(callback)).status, 200)
  })
})
assert(challenge)
await signIn(() => assert.fail("Unexpected second login"))
assert.equal(refreshes, 1)
const { url, listener, password } = await bridge()
const headers = { authorization: "Basic " + btoa("opencode:" + password), "content-type": "application/json" }
async function request(route: string, body?: object) {
  const res = await fetch(url + (route.startsWith("/") ? route : "/api/session/ses_legacy/" + route), {
    headers,
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  assert(res.ok, route + ": " + res.status + " " + raw.slice(0, 240))
  return raw
}
try {
  const controller = new AbortController()
  const events = await fetch(url + "/api/event", { headers, signal: controller.signal })
  assert.equal(events.status, 200)
  const stream = (async () => {
    const decoder = new TextDecoder()
    let data = ""
    for await (const chunk of events.body!) {
      data += decoder.decode(chunk, { stream: true })
      if (data.includes('"session.execution.succeeded"')) return data
    }
    return ""
  })()
  await request("agent", { agent: "build" })
  await request("model", { model: { id: "test-model", providerID: "bharatcode" } })
  const prompt = { id: "msg_followup", text: "continue this chat", metadata: { agent: "build" } }
  const ack = JSON.parse(await request("prompt", prompt))
  assert.equal(ack.data.id, prompt.id)
  assert.equal(JSON.parse(await request("prompt", prompt)).data.id, prompt.id)
  for (let i = 0; i < 60; i++) {
    const history = await request("message?order=desc&limit=30")
    if (history.includes("preview answer")) break
    if (i === 59) throw new Error("No complete reply, requests=" + turns.length + " history=" + history.slice(0, 640))
    await Bun.sleep(200)
  }
  const replies = turns.filter((t) => t.includes("continue this chat"))
  const data = await Promise.race([stream, Bun.sleep(5000).then(() => "")])
  assert(data, "No terminal event on the native event stream")
  const frames = data
    .split("\n\n")
    .filter((x) => x.startsWith("data: "))
    .map((x) => JSON.parse(x.slice(6)))
  const types = frames.map((event) => event.type)
  assert.equal(types.filter((type) => type === "session.execution.started").length, 1)
  assert.equal(frames.find((event) => event.type === "session.prompted").data.text, prompt.text)
  assert.equal(frames.find((event) => event.type === "session.text.delta").data.ordinal, 0)
  assert(data.includes("preview answer"))
  assert(!types.some((type) => type.startsWith("session.next.")))
  controller.abort()
  assert.equal(replies.length, 1)
  for (const text of ["historical question", "historical answer"]) assert(replies[0].includes(text))
  const { directory } = JSON.parse(await request("/api/experimental/location/scratch", { directory: process.cwd() }))
  assert.equal(path.dirname(directory), path.join(home, "opencode", "scratch"))
  assert.deepEqual(JSON.parse(await request("/api/rpc/opencode.goal/get", {})), { output: null })
  const next = JSON.parse(
    await request("/api/session", {
      id: "ses_newtest",
      location: { directory },
      agent: "build",
      model: { id: "test-model", providerID: "bharatcode" },
    }),
  ).data
  assert.equal(next.id, "ses_newtest")
  await request("/api/session/ses_newtest/prompt", { id: "msg_newtest", text: "fresh question" })
  for (let i = 0; i < 60; i++) {
    const history = await request("/api/session/ses_newtest/message?limit=20")
    if (history.includes("preview answer")) break
    if (i === 59) throw new Error("No reply in fresh session")
    await Bun.sleep(200)
  }
  const fresh = turns.filter((t) => t.includes("fresh question"))
  assert.equal(fresh.length, 1)
  assert(!fresh[0].includes("historical answer"))
  assert.deepEqual(JSON.parse(await request("/api/session/ses_newtest/inbox")).data, [])
  await request("/api/session/ses_newtest/prompt", { id: "msg_expired", text: "test expired account" })
  for (let i = 0; i < 60; i++) {
    const history = await request("/api/session/ses_newtest/message?limit=20")
    assert(!history.includes("obsolete pricing"))
    if (history.includes(process.platform === "darwin" ? "hold Option" : "--switch-account")) break
    if (i === 59) throw new Error("Failed chat did not show recovery guidance")
    await Bun.sleep(200)
  }
  assert.equal(turns.filter((t) => t.includes("test expired account")).length, 1)
  console.log("OAuth, token rotation, prior context, deduplication, streamed reply and fresh scratch chat OK")
} finally {
  await listener.stop(true)
  await mock.stop(true)
}
process.exit(0)
