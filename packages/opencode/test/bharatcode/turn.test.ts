import { expect, test } from "bun:test"
import { turnHeaders, turnKind } from "@/bharatcode/turn"
import { MODEL_API_BASE_URL as baseURL } from "@/bharatcode/account"

const initial = { step: 1, userID: "msg_fresh", hasToolCalls: false, parts: [{ type: "text", text: "question" }] }
const provider = { id: "bharatcode", options: { baseURL } }
const model = { providerID: "bharatcode", api: { id: "deepseek-v4.1-flash", url: baseURL }, options: {} }
const send = {
  turn: turnKind(initial),
  user: { id: "msg_fresh" },
  agent: { mode: "primary" },
  model,
  messages: [{ role: "user" }],
} as const

test("a new user turn after an unrelated response and a tool continuation are distinct", () => {
  expect(turnKind({ ...initial, assistantParent: "msg_old", hasToolCalls: true })).toBe("send")
  expect(turnHeaders(send, provider)).toEqual({ "x-bharatcode-turn": "send:msg_fresh" })
  const turn = turnKind({ ...initial, step: 2, assistantParent: initial.userID, hasToolCalls: true })
  expect(turnHeaders({ ...send, turn, messages: [{ role: "tool" }] }, provider)).toEqual({
    "x-bharatcode-turn": "tool:msg_fresh",
  })
  expect(turnHeaders({ ...send, turn }, provider)).toEqual({})
})

test("automatic sends, reminders, recovery and silent tools cannot claim a user action", () => {
  expect(turnKind({ ...initial, resume: true })).toBeUndefined()
  expect(turnKind({ ...initial, step: 2 })).toBeUndefined()
  expect(turnKind({ ...initial, assistantParent: initial.userID })).toBeUndefined()
  for (const extra of [{ synthetic: true }, { ignored: true }, { text: "  " }, { type: "compaction" }]) {
    expect(turnKind({ ...initial, parts: [{ ...initial.parts[0], ...extra }] })).toBeUndefined()
  }
})

test("no hint for child, title, overridden route, other model or invalid message ID", () => {
  for (const extra of [
    { small: true },
    { parentSessionID: "ses_parent" },
    { agent: { mode: "subagent" } },
    { toolChoice: "required" },
    { user: { id: "text" } },
    { messages: [{ role: "tool" }] },
    { model: { ...model, providerID: "other" } },
    { model: { ...model, api: { ...model.api, id: "deepseek-v4.1-flash-lite" } } },
    { model: { ...model, api: { ...model.api, url: baseURL + "/other" } } },
  ]) {
    expect(turnHeaders({ ...send, ...extra }, provider)).toEqual({})
  }
  expect(turnHeaders(send, { ...provider, options: { endpoint: baseURL + "/other" } })).toEqual({})
  expect(turnHeaders(send, { ...provider, id: "other" })).toEqual({})
})
