import { expect, test } from "bun:test"
import { nativeEvents } from "./events"

function fixture() {
  const abort = new AbortController()
  const interrupts = new EventTarget()
  const input = new TransformStream<Uint8Array, Uint8Array>()
  const writer = input.writable.getWriter()
  const active = new Set<string>()
  let polls = 0
  const stream = nativeEvents(
    new Response(input.readable, { headers: { "content-type": "text/event-stream" } }),
    async () => {
      polls++
      return Object.fromEntries([...active].map((id) => [id, true]))
    },
    abort.signal,
    interrupts,
  )
  type Data = {
    sessionID: string
    ordinal?: number
    inboxID?: string
    item: { payload: { text: string } }
    error: { message: string }
    text?: string
    delta?: string
  }
  const events: { type: string; data: Data }[] = []
  const reader = (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of stream.body!) {
      for (const line of decoder.decode(chunk).split("\n")) {
        if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)))
      }
    }
  })().catch((e) => {
    if (!abort.signal.aborted) throw e
  })
  const send = async (type: string, data: Record<string, unknown> = {}) => {
    const value = { id: "evt_" + events.length, type: "session.next." + type, data: { sessionID: "chat", ...data } }
    const bytes = new TextEncoder().encode("data: " + JSON.stringify(value) + "\n\n")
    const pos = bytes.indexOf(0xe2)
    const split = pos === -1 ? bytes.length - 1 : pos + 1
    await writer.write(bytes.slice(0, split))
    await writer.write(bytes.slice(split))
  }
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 180; i++) {
      if (predicate()) return
      await Bun.sleep(20)
    }
    throw new Error("No expected event: " + events.map((e) => e.type))
  }
  return {
    send,
    until,
    active,
    events,
    interrupts,
    polls: () => polls,
    lifecycle: () => events.filter((e) => e.type.startsWith("session.execution.")).map((e) => e.type),
    close: async () => {
      abort.abort()
      await reader
    },
  }
}

test("idle streams release their upstream reader on abort, subscriber exit or invalid data", async () => {
  for (const mode of ["aborted", "idle", "disconnect", "invalid"]) {
    const abort = new AbortController()
    if (mode === "aborted") abort.abort()
    let cancelled = 0
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === "invalid") controller.enqueue(new TextEncoder().encode("data: x\n\n"))
      },
      cancel() {
        cancelled++
      },
    })
    const events = nativeEvents(new Response(input), async () => ({}), abort.signal, new EventTarget())
    const reader = events.body!.getReader()
    const pending = reader.read()
    if (mode === "idle") abort.abort()
    if (mode === "disconnect") await reader.cancel()
    if (mode === "invalid") await expect(pending).rejects.toThrow()
    else expect((await pending).done).toBe(true)
    await Bun.sleep(1)
    expect(cancelled).toBe(1)
    expect(input.locked).toBe(false)
  }
})

test("desktop stream: one busy cycle across tool steps; split UTF-8, inbox, part ordinals", async () => {
  const f = fixture()
  try {
    f.active.add("chat")
    const user = { messageID: "msg_followup", prompt: { text: "test €" }, delivery: "queue" }
    await f.send("prompt.admitted", user)
    await f.send("prompted", user)
    await f.send("step.started")
    await f.send("reasoning.delta", { reasoningID: "r" })
    await f.send("text.started", { textID: "a" })
    await f.send("text.delta", { textID: "a", delta: "€" })
    await f.send("text.started", { textID: "b" })
    await f.send("step.ended", { finish: "tool-calls" })
    await f.until(() => f.polls() > 0)
    expect(f.lifecycle()).toEqual(["session.execution.started"])
    expect(f.events.find((e) => e.type === "session.inbox.enqueued")?.data.item.payload.text).toBe("test €")
    expect(f.events.find((e) => e.type === "session.inbox.delivered")?.data.inboxID).toBe("msg_followup")
    expect(f.events.find((e) => e.type === "session.prompted")?.data.text).toBe("test €")
    expect(f.events.filter((e) => "ordinal" in e.data).map((e) => e.data.ordinal)).toEqual([0, 0, 0, 1])
    await f.send("step.started")
    await f.send("text.delta", { textID: "c", delta: "answer" })
    await f.send("step.ended")
    f.active.delete("chat")
    await f.until(() => f.lifecycle().length === 2)
    expect(f.lifecycle()[1]).toBe("session.execution.succeeded")
    expect(f.events.find((e) => e.data.delta === "answer")?.data.ordinal).toBe(0)
  } finally {
    await f.close()
  }
})

test("failures before first step, rejected plan and Stop finish independent sessions exactly once", async () => {
  const f = fixture()
  try {
    await f.send("prompted")
    await f.send("step.started", { sessionID: "billing" })
    await f.send("step.failed", {
      sessionID: "billing",
      error: {
        message:
          'Provider request failed with HTTP 402: {"error":{"code":"subscription_required","message":"obsolete pricing"}}',
      },
    })
    await f.send("step.started", { sessionID: "stop" })
    await f.until(() => f.lifecycle().length === 3)
    f.interrupts.dispatchEvent(new CustomEvent("interrupt", { detail: "stop" }))
    await f.send("step.failed", { sessionID: "stop", error: { message: "interrupted" } })
    await f.until(() => f.lifecycle().length >= 6)
    const done = f.events.filter((e) => e.type.startsWith("session.execution.") && !e.type.endsWith(".started"))
    expect(done.length).toBe(3)
    expect(done.find((e) => e.data.sessionID === "stop")?.type).toBe("session.execution.interrupted")
    expect(done.find((e) => e.data.sessionID === "chat")?.data.error.message).toContain("No reply")
    expect(done.find((e) => e.data.sessionID === "billing")?.data.error.message).toContain(
      process.platform === "darwin" ? "hold Option" : "--switch-account",
    )
    expect(JSON.stringify(f.events)).not.toContain("obsolete pricing")
  } finally {
    await f.close()
  }
})
