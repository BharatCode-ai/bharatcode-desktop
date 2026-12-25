import path from "node:path"
import { homedir } from "node:os"
import { realpath, rm } from "node:fs/promises"
import { desktop, persistent, privateRoot } from "./profile"
import { isolated } from "./environment"
import { pins, verifyDigest } from "./pins"
declare const PREVIEW_WINDOW_DIGEST: string
declare const PREVIEW_BROWSE_DIGEST: string

// Start the system browser from the original user profile. Service HOME
// and LOCALAPPDATA belong only to the isolated preview.
function browser(message: unknown) {
  if (message && typeof message === "object" && "membership" in message && message.membership === true) {
    return open("https://bharatcode.ai/account#student-email-title")
  }
  if (!message || typeof message !== "object" || !("authorize" in message) || typeof message.authorize !== "string")
    return
  const target = URL.parse(message.authorize)
  if (
    !target ||
    target.origin !== "https://auth.bharatcode.ai" ||
    target.pathname !== "/auth/v1/oauth/authorize" ||
    target.searchParams.get("code_challenge_method") !== "S256" ||
    !target.searchParams.has("state") ||
    target.username ||
    target.password ||
    target.searchParams.get("redirect_uri") !== "http://127.0.0.1:27182/callback"
  )
    return
  open(target.href)
}
function open(url: string) {
  const cmd =
    process.platform === "win32"
      ? [path.join(process.env.SystemRoot!, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url]
      : [process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", url]
  Bun.spawn(cmd, { cwd: homedir(), stdout: "ignore", stderr: "ignore" }).unref()
}

function native() {
  const dir = path.dirname(process.execPath)
  if (process.platform === "darwin")
    return path.join(dir, "BharatCode Rust Preview.app/Contents/MacOS/bharatcode-desktop")
  return path.join(dir, "bharatcode-desktop.exe")
}

async function main() {
  const [arg] = process.argv.slice(2)
  if (arg === "--service") {
    process.argv.splice(2, 1)
    await import("./service")
    return
  }
  const mode =
    arg === "--check"
      ? "check"
      : arg === "--logout"
        ? "logout"
        : arg === "--verify"
          ? "verify"
          : arg === "--switch-account"
            ? "switch"
            : "preview"
  const interactive = mode === "preview" || mode === "switch"
  const parent = path.join(homedir(), ".bharatcode-rust-preview")
  const binary = interactive ? native() : process.execPath
  if (!(await Bun.file(binary).exists())) throw new Error("Extract the whole preview archive.")
  if (mode !== "logout") {
    const dir = path.dirname(process.execPath)
    if (process.platform === "win32")
      await Promise.all([
        verifyDigest(path.join(dir, "bharatcode-server.exe"), pins.windows.binary),
        verifyDigest(path.join(dir, "bharatcode-desktop.exe"), PREVIEW_WINDOW_DIGEST),
        verifyDigest(path.join(dir, "browse.exe"), PREVIEW_BROWSE_DIGEST),
      ])
    if (
      process.platform === "darwin" &&
      Bun.spawnSync(["/usr/bin/codesign", "--verify", "--deep", "--strict", path.resolve(dir, "../..")], {
        stdout: "ignore",
        stderr: "ignore",
      }).exitCode !== 0
    )
      throw new Error("Unsafe preview runtime signature")
  }
  const root = mode === "check" ? await privateRoot(parent) : await persistent(desktop().database, parent)
  const child = Bun.spawn([process.execPath, "--service", binary, mode], {
    cwd: root,
    env: { ...isolated(root), ...(mode === "check" ? {} : { BHARATCODE_MIGRATION_SOURCE: desktop().database }) },
    ...(interactive ? { ipc: browser } : {}),
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await child.exited
  if (mode === "check") {
    const scratch = process.platform === "win32" ? path.dirname(root) : root
    if (
      path.dirname(scratch) === (await realpath(parent)) &&
      /^preview-[a-zA-Z0-9]{6}$/.test(path.basename(scratch)) &&
      (await realpath(scratch)) === scratch
    )
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  process.exit(code)
}

try {
  await main()
} catch (error) {
  if (
    typeof error === "object" &&
    error &&
    "_tag" in error &&
    error._tag === "AuthError" &&
    "operation" in error &&
    "reason" in error
  ) {
    console.error("Preview credential store:", error.operation, error.reason)
    process.exit(1)
  }
  const message = error instanceof Error ? error.message : ""
  console.error(
    /^(Unsafe preview|Cannot load BharatCode|Extract the whole|BharatCode sign-in|Account check unavailable|Could not open the preview)/.test(
      message,
    )
      ? message
      : "BharatCode Preview could not start. Close other preview windows, check your network and retry.",
  )
  process.exit(1)
}
