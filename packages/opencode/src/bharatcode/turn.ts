import { MODEL_API_BASE_URL as baseURL } from "./account"

// Only the root prompt loop can opt in. A user role alone can also be a
// synthetic reminder, a resumed assistant, a compaction or a title request.
export function turnKind(input: {
  step: number
  userID: string
  assistantParent?: string
  hasToolCalls: boolean
  parts?: readonly { type: string; synthetic?: boolean; ignored?: boolean; text?: string }[]
  resume?: boolean
}) {
  if (input.resume && input.step === 1) return
  if (input.assistantParent === input.userID) return input.hasToolCalls ? "tool" : undefined
  if (input.step !== 1) return
  if (input.parts?.some((p) => p.type === "text" && !p.synthetic && !p.ignored && p.text?.trim())) return "send"
}

// Use a per-request header, never provider defaults shared across chats.
export function turnHeaders(
  input: {
    turn?: "send" | "tool"
    user: { id: string }
    small?: boolean
    parentSessionID?: string
    agent: { mode: string }
    model: { providerID: string; api: { id: string; url: string }; options: Record<string, unknown> }
    messages: readonly { role: string }[]
    toolChoice?: string
  },
  provider: { id: string; options: Record<string, unknown> },
): Record<string, string> {
  if (!input.turn || input.parentSessionID || input.small || input.agent.mode === "subagent") return {}
  if (input.model.providerID !== "bharatcode" || provider.id !== "bharatcode") return {}
  if (input.model.api.id !== "deepseek-v4.1-flash" || input.toolChoice === "required") return {}
  for (const url of [
    input.model.api.url,
    input.model.options.baseURL,
    input.model.options.endpoint,
    provider.options.baseURL,
    provider.options.endpoint,
  ]) {
    if (url !== undefined && (typeof url !== "string" || url.replace(/\/+$/, "") !== baseURL)) return {}
  }
  if (input.messages.at(-1)?.role !== (input.turn === "send" ? "user" : "tool")) return {}
  if (!/^msg_[a-zA-Z0-9_-]{1,92}$/.test(input.user.id)) return {}
  return { "x-bharatcode-turn": input.turn + ":" + input.user.id }
}
