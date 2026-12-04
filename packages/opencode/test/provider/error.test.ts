import { describe, expect, test } from "bun:test"
import { APICallError } from "ai"
import { ProviderError } from "@/provider/error"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { BharatCodeModel } from "@/bharatcode/model"
import { MessageV2 } from "@/session/message-v2"

const STUDENT_REFUSAL =
  "DeepSeek is included with BharatCode Pro. Students get a special discount on Pro: message us on WhatsApp at +91 94083 20098 or email contact@bharatcode.ai. Meanwhile, Qwen 3.8 27B (qwen-3.8-27b) is free for students. Select it in your model picker."

function bharatcodeError(statusCode: number, error: Record<string, unknown>) {
  return ProviderError.parseAPICallError({
    providerID: ProviderV2.ID.make("bharatcode"),
    error: new APICallError({
      message: typeof error.message === "string" ? error.message : "Forbidden",
      url: "https://bharatcode.ai/api/model/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      responseBody: JSON.stringify({ error }),
    }),
  })
}

describe("BharatCode API refusals", () => {
  test("replaces the obsolete Pro-only refusal with student self-service and never retries it", () => {
    const parsed = bharatcodeError(402, {
      message: "BharatCode App is only available to Pro subscribers.",
      code: "subscription_required",
      action_url: "https://untrusted.invalid/verify",
    })
    expect(parsed).toMatchObject({
      type: "api_error",
      statusCode: 402,
      isRetryable: false,
      message: BharatCodeModel.ACCESS_REQUIRED_MESSAGE,
    })
    expect(parsed.message).toContain("Lite, Pro or verified student")
    expect(parsed.message).toContain("https://bharatcode.ai/account#student-email-title")
    expect(parsed.message).not.toContain("help@")
    expect(parsed.message).not.toContain("untrusted.invalid")
    if (parsed.type === "api_error") expect(parsed.responseBody).toBeUndefined()
  })

  test("does not turn unrelated denials into a student-verification instruction", () => {
    expect(bharatcodeError(401, { message: "Sign in again", code: "subscription_required" }).message).not.toBe(
      BharatCodeModel.ACCESS_REQUIRED_MESSAGE,
    )
    expect(bharatcodeError(429, { message: "Daily limit reached", code: "student_daily_limit" }).message).not.toBe(
      BharatCodeModel.ACCESS_REQUIRED_MESSAGE,
    )
    expect(
      BharatCodeModel.apiDenialMessage({
        providerID: "other",
        status: 402,
        errorCode: "subscription_required",
        serverMessage: "Other provider requires payment",
      }),
    ).toBeUndefined()
  })

  test("shows the server's plan refusal instead of the generic text", () => {
    const parsed = bharatcodeError(403, {
      message: STUDENT_REFUSAL,
      type: "model_not_in_plan",
      code: "model_not_in_plan",
      action_url: "https://bharatcode.ai/subscribe",
    })
    expect(parsed).toMatchObject({ type: "api_error", message: STUDENT_REFUSAL, isRetryable: false, statusCode: 403 })
    if (parsed.type === "api_error") expect(parsed.responseBody).toBeUndefined()
  })

  test("sanitizes the server text and falls back to the generic text when it is empty", () => {
    expect(bharatcodeError(403, { message: "Needs\u0000 Pro.\n\n Upgrade.", code: "model_not_in_plan" }).message).toBe(
      "Needs Pro. Upgrade.",
    )
    expect(bharatcodeError(403, { message: "x".repeat(2000), code: "model_not_in_plan" }).message.length).toBe(600)
    for (const message of ["", "  \u0007 ", 42])
      expect(bharatcodeError(403, { message, code: "model_not_in_plan" }).message).toBe(
        BharatCodeModel.MODEL_ACCESS_DENIED_MESSAGE,
      )
  })

  test("shows an invalid-request rejection as-is and does not retry it", () => {
    const message = "The model rejected this request: max_tokens must be at most 5000"
    expect(bharatcodeError(400, { message, type: "invalid_request_error", code: "invalid_request" })).toMatchObject({
      type: "api_error",
      message,
      isRetryable: false,
      statusCode: 400,
    })
  })
})

describe("provider stream errors", () => {
  test("retries provider stream errors without a code", () => {
    const messages = [
      "The model is currently at capacity due to high demand. Please try again in a few minutes, or use a higher service tier for priority processing: https://docs.x.ai/developers/advanced-api-usage/priority-processing",
      "The model is temporarily unavailable.",
    ]

    for (const message of messages)
      expect(
        ProviderError.parseStreamError({
          type: "error",
          error: { message },
        }),
      ).toEqual({
        type: "api_error",
        message,
        isRetryable: true,
        responseBody: JSON.stringify({ type: "error", error: { message } }),
      })
  })

  // Exactly what the BharatCode API streamed back for a Qwen 3.8 27B prompt over the window. The AI SDK
  // hands this object to the processor as-is; only its onError log wraps it as `{ error }`.
  const BHARATCODE_OVERFLOW = {
    message:
      "The model rejected this request: This model's maximum context length is 262144 tokens. However, you requested 32000 output tokens and your prompt contains at least 230145 input tokens, for a total of at least 262145 tokens. Please reduce the length of the input prompt or the number of requested output tokens. (parameter=input_tokens)",
    type: "invalid_request_error",
    code: "context_length_exceeded",
  }

  test("recognises a bare in-stream context overflow", () => {
    expect(ProviderError.parseStreamError(BHARATCODE_OVERFLOW)).toEqual({
      type: "context_overflow",
      message: BHARATCODE_OVERFLOW.message,
      responseBody: JSON.stringify(BHARATCODE_OVERFLOW),
    })
  })

  test("recognises the same overflow still wrapped in the raw chunk's error field", () => {
    expect(ProviderError.parseStreamError({ error: BHARATCODE_OVERFLOW })?.type).toBe("context_overflow")
  })

  test("recognises a bare in-stream overflow by its wording when there is no code", () => {
    const error = { message: "This model's maximum context length is 262144 tokens." }
    expect(ProviderError.parseStreamError(error)?.type).toBe("context_overflow")
  })

  test("leaves other bare in-stream errors unclassified", () => {
    expect(
      ProviderError.parseStreamError({
        message: "Invalid tool schema",
        type: "invalid_request_error",
        code: "invalid_request",
      }),
    ).toBeUndefined()
  })

  test("turns a bare in-stream overflow into a session context overflow", () => {
    expect(MessageV2.fromError(BHARATCODE_OVERFLOW, { providerID: ProviderV2.ID.make("bharatcode") }).name).toBe(
      "ContextOverflowError",
    )
  })
})
