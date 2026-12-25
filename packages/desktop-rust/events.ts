import { randomUUID } from "node:crypto"
import { MODEL_ACCESS_REQUIRED } from "../core/src/util/model-recovery"

type Data = Record<string, unknown>
type Wire = { id: string; type: string; created?: number; data: Data }
type Run = {
  result?: "succeeded" | "failed" | "interrupted"
  error?: unknown
  text: Map<string, number>
  reasoning: Map<string, number>
  missed?: boolean
}

// Display the same recovery advice for live events and re-opened messages.
// The provider error may contain a stale plan description or an entire HTTP
// response. Do not expose that payload in a desktop notification.
export function displayError(value: unknown) {
  if (!value || typeof value !== "object" || !("message" in value) || typeof value.message !== "string") return value
  const http = /^Provider request failed with HTTP (\d{3})\b/.exec(value.message)
  if (!http) return value
  const status = http[1]
  const change =
    process.platform === "darwin"
      ? "To switch accounts, quit the preview and hold Option while opening it."
      : "To switch accounts, close the preview and run BharatCode-Preview --switch-account."
  let message = "BharatCode request failed (HTTP " + status + "). Please try again."
  if (status === "402" && value.message.includes("subscription_required"))
    message = MODEL_ACCESS_REQUIRED + " " + change
  else if (status === "402" && value.message.includes("renewal_required"))
    message = "Your renewal needs attention. Complete it at https://bharatcode.ai/account before retrying."
  else if (status === "401") message = "Sign in again. " + change
  else if (status === "403" && value.message.includes("model_not_in_plan"))
    message =
      "Your current plan does not include this model. Choose another model or check https://bharatcode.ai/account."
  else if (status === "429") message = "BharatCode is rate limiting this request. Wait a moment before retrying."
  return { type: "unknown", message }
}

const frame = (event: Wire) => "data: " + JSON.stringify(event) + "\n\n"
const execution = (kind: string, sessionID: string, details: Data = {}) =>
  frame({
    id: "evt_" + randomUUID(),
    type: "session.execution." + kind,
    created: Date.now(),
    data: { sessionID, ...details },
  })

// Rune 2.6 expects flattened prompts, per-kind part ordinals and a separate
// execution lifecycle. The pinned server records session.next.* and only
// emits step boundaries (a tool step need not be the last step).
export function nativeEvents(
  response: Response,
  active: () => Promise<Record<string, unknown>>,
  signal: AbortSignal,
  interrupts: EventTarget,
) {
  const runs = new Map<string, Run>()
  let buffer = ""
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  function translate(event: Wire) {
    const { data } = event
    if (!data || typeof event.type !== "string") return frame(event)
    const sessionID = data.sessionID
    if (typeof sessionID !== "string" || !event.type.startsWith("session.next.")) return frame(event)
    event.created = Number(data.timestamp) || Date.now()
    event.type = event.type.replace("session.next.", "session.")
    if (event.type === "session.prompted") {
      Object.assign(data, data.prompt, { time: { created: event.created } })
      delete data.prompt
    }
    if (event.type === "session.prompt.admitted") {
      event.type = "session.inbox.enqueued"
      event.data = {
        sessionID,
        inboxID: data.messageID,
        item: { type: "user", delivery: data.delivery, payload: data.prompt },
      }
      return frame(event)
    }
    if (event.type === "session.step.failed") data.error = displayError(data.error)
    const start = event.type === "session.prompted" || event.type === "session.step.started"
    let run = runs.get(sessionID)
    const delivery =
      event.type === "session.prompted"
        ? frame({
            id: "evt_" + randomUUID(),
            type: "session.inbox.delivered",
            created: event.created,
            data: { sessionID, inboxID: data.messageID },
          })
        : ""
    const prefix = delivery + (start && !run ? execution("started", sessionID) : "")
    if (start) {
      run = { text: new Map(), reasoning: new Map() }
      runs.set(sessionID, run)
    }
    if (!run) return frame(event)
    for (const kind of ["text", "reasoning"] as const) {
      const id = data[kind + "ID"]
      if (typeof id !== "string") continue
      if (!run[kind].has(id)) run[kind].set(id, run[kind].size)
      data.ordinal = run[kind].get(id)
    }
    if (run.result !== "interrupted" && event.type === "session.step.ended") run.result = "succeeded"
    if (run.result !== "interrupted" && event.type === "session.step.failed") {
      run.result = "failed"
      run.error = data.error
    }
    return prefix + frame(event)
  }
  // Confirm idle against the local coordinator, never by guessing from
  // finish_reason or by resuming a session. Also catch pre-step failures.
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const interrupted = (event: Event) => {
    const run = runs.get((event as CustomEvent<string>).detail)
    if (run) run.result = "interrupted"
  }
  // Bun 1.3.14 can leave pipeTo waiting for the next SSE chunk on
  // abort. Close the subscriber and cancel its pending read directly.
  const source = response.body!.getReader()
  let output: ReadableStreamDefaultController<Uint8Array>
  function abort() {
    if (closed) return
    output.close()
    stop(signal.reason)
  }
  function stop(reason?: unknown) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    interrupts.removeEventListener("interrupt", interrupted)
    signal.removeEventListener("abort", abort)
    runs.clear()
    void source
      .cancel(reason)
      .finally(() => source.releaseLock())
      .catch(() => {})
  }
  function check() {
    if (closed || timer || !runs.size) return
    timer = setTimeout(async () => {
      const snapshot = Array.from(runs)
      const current = await active().catch(() => undefined)
      if (closed) return
      if (current) {
        for (const [id, run] of snapshot) {
          if (runs.get(id) !== run) continue
          if (Object.hasOwn(current, id)) {
            run.missed = false
            continue
          }
          // Allow in-flight event dispatch to catch up to the active map.
          if (!run.result && !run.missed) {
            run.missed = true
            continue
          }
          runs.delete(id)
          const kind = run.result ?? "failed"
          const details =
            kind === "failed"
              ? {
                  error: run.error ?? {
                    type: "unknown",
                    message: "No reply was received. Check your sign-in and connection, then try again.",
                  },
                }
              : kind === "interrupted"
                ? { reason: "user" }
                : {}
          try {
            output.enqueue(encoder.encode(execution(kind, id, details)))
          } catch {
            stop()
            return
          }
        }
      }
      timer = undefined
      check()
    }, 500)
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller
      if (signal.aborted) return abort()
      interrupts.addEventListener("interrupt", interrupted)
      signal.addEventListener("abort", abort, { once: true })
    },
    async pull() {
      try {
        while (!closed) {
          const chunk = await source.read()
          if (closed) return
          if (chunk.done) {
            output.close()
            return stop()
          }
          // Wait for a full frame even if a network chunk ends within a
          // UTF-8 character. The server emits one JSON data line per frame.
          buffer += decoder.decode(chunk.value, { stream: true })
          let end = buffer.indexOf("\n\n")
          if (end === -1) continue
          while (end !== -1) {
            const raw = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            const value = raw.startsWith("data: ") ? translate(JSON.parse(raw.slice(6))) : raw + "\n\n"
            output.enqueue(encoder.encode(value))
            end = buffer.indexOf("\n\n")
          }
          return check()
        }
      } catch (error) {
        stop(error)
        throw error
      }
    },
    cancel: stop,
  })
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return new Response(stream, { headers })
}
