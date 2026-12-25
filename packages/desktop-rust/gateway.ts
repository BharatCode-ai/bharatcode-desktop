import { randomBytes, timingSafeEqual } from "node:crypto"
import { apiDenialMessage } from "../opencode/src/bharatcode/model"
import type { Model } from "../opencode/src/bharatcode/catalog"

export type CodingModel = {
  id: string
  name: string
  context: number
  output: number
  input: readonly string[]
  tools: boolean
  reasoning: boolean
  variants?: string[]
}

export async function catalog() {
  const { catalogRuntime } = await import("./account-runtime")
  const { BharatCodeCatalog: bc } = await import("../opencode/src/bharatcode/catalog")
  const convert = (model: Model): CodingModel[] => {
    const eligible = bc.codingEligibility(model)
    if (!eligible.eligible) return []
    return [
      {
        id: model.id,
        name: model.displayName,
        context: model.contextWindow!,
        output: model.maxOutputTokens!,
        input: eligible.input,
        tools: eligible.toolCalling,
        reasoning: eligible.reasoning,
        variants: bc.toV2Model(model)?.variants.map((item) => item.id),
      },
    ]
  }
  for (let retry = 0; retry < 3; retry++) {
    const entries = await catalogRuntime.runPromise((service) => service.list({ force: true })).catch(() => undefined)
    const models = entries?.flatMap(convert)
    if (models?.length) return models
    if (retry < 2) await Bun.sleep(500 * (retry + 1))
  }
  throw new Error("Cannot load BharatCode models. Check your connection and reopen the preview.")
}

export type Generate = (body: string, signal: AbortSignal) => Promise<Response>
export const generate: Generate = async (body, signal) => {
  const { BharatCodeAccount: account } = await import("../opencode/src/bharatcode/account")
  const { accountRuntime } = await import("./account-runtime")
  signal.throwIfAborted()
  // authenticatedFetch refreshes a stale token under the existing account lock.
  // Never forward browser or provider headers, follow redirects, or replay streams.
  return accountRuntime.runPromise((service) =>
    service.authenticatedFetch(account.MODEL_API_BASE_URL + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      redirect: "error",
      signal,
      body,
    }),
  )
}

function failure(status: number, message: string, code?: string, retry?: string | null) {
  const headers = new Headers({ "cache-control": "no-store" })
  if (retry) headers.set("retry-after", retry)
  return Response.json({ error: { message, code, type: "bharatcode_error" } }, { status, headers })
}

const login = "Your BharatCode session needs attention. Sign in again from BharatCode Account, then retry."

async function denied(res: Response) {
  const info = await res.json().catch(() => undefined)
  const error = info?.error ?? info
  const code = typeof error?.code === "string" && /^[\w.-]{1,80}$/.test(error.code) ? error.code : undefined
  const denial = apiDenialMessage({
    providerID: "bharatcode",
    status: res.status,
    errorCode: code,
    serverMessage: error?.message,
  })
  const messages: Record<number, string> = {
    400: "BharatCode could not process this prompt. Check the model, attached files and context size.",
    401: login,
    403: "This model is unavailable for your BharatCode account.",
    413: "The message is too large for BharatCode. Shorten the request or remove large attachments.",
    429: "BharatCode is busy. Wait for the current cooldown and retry.",
  }
  return failure(
    res.status >= 400 ? res.status : 502,
    denial ?? messages[res.status] ?? "BharatCode could not complete this request. Please retry.",
    code,
    res.headers.get("retry-after"),
  )
}

export function authorized(request: Request, port: number, expected: Buffer) {
  const auth = Buffer.from(request.headers.get("authorization") ?? "")
  return (
    request.headers.get("host") === "127.0.0.1:" + port &&
    !request.headers.has("origin") &&
    auth.length === expected.length &&
    timingSafeEqual(auth, expected)
  )
}

export type Diagnostic = (event: string, code?: number) => void

// The private server receives only a per-launch loopback capability. It never
// sees the user's OAuth token, account file, or the address of an arbitrary proxy.
export function gateway(models: CodingModel[], send: Generate = generate, record: Diagnostic = () => {}) {
  const key = randomBytes(32).toString("hex")
  const expected = Buffer.from("Bearer " + key)
  const ids = new Set(models.map((model) => model.id))
  const listener = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    error() {
      return failure(502, "BharatCode request failed.")
    },
    async fetch(request, server) {
      if (!authorized(request, server.port!, expected)) return new Response(null, { status: 401 })
      const route = new URL(request.url)
      if (route.pathname !== "/v1/chat/completions" || request.method !== "POST" || route.search)
        return new Response(null, { status: 404 })
      const body = await request.text()
      const payload = await Promise.resolve()
        .then(() => JSON.parse(body))
        .catch(() => undefined)
      if (!ids.has(payload?.model) || !Array.isArray(payload?.messages))
        return failure(400, "Select a current BharatCode model.", "invalid_model")
      try {
        const res = await send(body, request.signal)
        record("generation", res.status)
        if (!res.ok) return await denied(res)
        const headers = new Headers({ "cache-control": "no-store" })
        for (const name of ["content-type", "x-request-id"]) {
          const value = res.headers.get(name)
          if (value) headers.set(name, value)
        }
        return new Response(res.body, { status: res.status, headers })
      } catch (error) {
        if (request.signal.aborted) return new Response(null, { status: 499 })
        if (error && typeof error === "object" && "_tag" in error && error._tag === "BharatCodeSignInRequired")
          return failure(401, login)
        record("transport", 503)
        return failure(503, "BharatCode could not reach the service. Check your connection and retry.")
      }
    },
  })
  return { listener, baseURL: "http://127.0.0.1:" + listener.port + "/v1", key }
}
