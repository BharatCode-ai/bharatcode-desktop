import path from "node:path"
import { homedir } from "node:os"
import { desktop, persistent, privateRoot } from "./profile"
import { isolated } from "./environment"
import { createHash } from "node:crypto"
import { mkdtemp, rename } from "node:fs/promises"

// Start the system browser from the original user profile. Service HOME
// and LOCALAPPDATA belong only to the isolated preview.
function browser(message: unknown) {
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
  const cmd =
    process.platform === "win32"
      ? [path.join(process.env.SystemRoot!, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", target.href]
      : [process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", target.href]
  Bun.spawn(cmd, { cwd: homedir(), stdout: "ignore", stderr: "ignore" }).unref()
}

async function digest(file: string) {
  const hash = createHash("sha256")
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
  return hash.digest("hex")
}

// A portable Mac kit can also use the pinned, intact upstream app. Never
// register its protocol, install its CLI or invoke Launch Services by app id.
async function native(root: string) {
  const dir = path.dirname(process.execPath)
  // The signed Mac launcher is a background app. The native window has
  // its own nested bundle, icon, Dock entry and single-instance identity.
  if (process.platform === "darwin" && dir.endsWith(".app/Contents/Helpers")) {
    return path.join(dir, "BharatCode Rust Preview.app/Contents/MacOS/bharatcode-desktop")
  }
  const binary = path.join(dir, process.platform === "win32" ? "bharatcode-desktop.exe" : "bharatcode-desktop")
  if (process.platform !== "darwin" || (await Bun.file(binary).exists())) return binary
  const archive = path.join(dir, "opencode-desktop-mac-arm64.zip")
  const app = path.join(root, "runtime-2.6.1", "OpenCode.app")
  const executable = path.join(app, "Contents/MacOS/OpenCode")
  if (!(await Bun.file(executable).exists())) {
    if ((await digest(archive)) !== "c57c9782a9c0f821322e77701e46e04f411a01bfb9ab607aab8f4fd1df2f68d9")
      throw new Error("Unsafe preview runtime archive")
    const temp = await mkdtemp(path.join(root, "extract-"))
    if (Bun.spawnSync(["/usr/bin/ditto", "-x", "-k", archive, temp]).exitCode !== 0)
      throw new Error("Extract the whole preview archive.")
    await rename(temp, path.dirname(app))
  }
  if (
    (await digest(executable)) !== "5b4f3b095e18869cdc7874708077d4dd7f918db445fc98d696403d76f42b4228" ||
    Bun.spawnSync(["/usr/bin/codesign", "--verify", "--deep", "--strict", app]).exitCode !== 0
  )
    throw new Error("Unsafe preview runtime signature")
  return executable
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
  const root = mode === "check" ? await privateRoot(parent) : await persistent(desktop().database, parent)
  const binary = interactive ? await native(root) : process.execPath
  if (!(await Bun.file(binary).exists())) throw new Error("Extract the whole preview archive.")
  const child = Bun.spawn([process.execPath, "--service", binary, mode], {
    cwd: root,
    env: isolated(root),
    ...(interactive ? { ipc: browser } : {}),
    stdout: "inherit",
    stderr: "inherit",
  })
  process.exit(await child.exited)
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
