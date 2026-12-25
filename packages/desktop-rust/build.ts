import { mkdir, mkdtemp, copyFile } from "node:fs/promises"
import path from "node:path"
import { nativeOverlay } from "./native"

const revision = "a16cfc2336b4e7a1f9ce2f0f9b218eb35c22a222"
const base = path.resolve(
  process.argv.slice(2).find((arg) => arg !== "--stage-only") ?? path.join(import.meta.dir, ".build"),
)
const repo = path.join(base, "upstream.git")
const target = path.join(base, "target")
await mkdir(base, { recursive: true })
async function run(cmd: string[], cwd = base, env = process.env) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "inherit", stderr: "inherit" })
  if ((await child.exited) !== 0) throw new Error(cmd[0] + " failed")
}
if (!(await Bun.file(path.join(repo, "HEAD")).exists())) {
  await run([
    "git",
    "clone",
    "--bare",
    "--depth",
    "1",
    "--single-branch",
    "--branch",
    "v2.6.1",
    "https://github.com/anomalyco/opencode.git",
    repo,
  ])
}
const git = ["git", "--git-dir=" + repo]
const head = Bun.spawnSync([...git, "rev-parse", "HEAD"], { cwd: base })
if (head.exitCode || head.stdout.toString().trim() !== revision) throw new Error("Unexpected upstream revision")
const stage = await mkdtemp(path.join(base, "src-"))
const archive = path.join(stage, "desktop.tar")
await run([...git, "archive", "--format=tar", "--output=" + archive, revision, "packages/desktop", "LICENSE"])
await run(["tar", "-xf", archive], stage)
const cwd = path.join(stage, "packages/desktop")
await nativeOverlay(cwd)
const source = path.join(cwd, "apps/desktop/src")
const dir = path.join(source, "bin/bharatcode-desktop")
await mkdir(dir, { recursive: true })
await copyFile(path.join(import.meta.dir, "src/preview.rs"), path.join(dir, "preview.rs"))
// Retain upstream's platform-specific allocators and native startup hooks.
const original = await Bun.file(path.join(source, "main.rs")).text()
const entry = "    opencode_desktop::run_native();"
if (original.split(entry).length !== 2) throw new Error("Native entry point changed")
await Bun.write(
  path.join(dir, "main.rs"),
  original.replace(entry, "    preview::check();\n" + entry) + "\nmod preview;\n",
)
if (!process.argv.includes("--stage-only")) {
  await run(
    [
      "cargo",
      "+1.99.1",
      "build",
      "--locked",
      "--no-default-features",
      "--features",
      "office",
      "-p",
      "opencode-desktop",
      "--bin",
      "bharatcode-desktop",
    ],
    cwd,
    {
      ...process.env,
      CARGO_TARGET_DIR: target,
      CARGO_PROFILE_DEV_DEBUG: "0",
      CARGO_INCREMENTAL: "0",
      OPENCODE_RUNE_WINDOW_TITLE: "BharatCode Rust Preview",
      OPENCODE_RUNE_BUNDLE_ID: "ai.bharatcode.desktop.preview",
      OPENCODE_RUNE_BUILD_CHANNEL: "dev",
      OPENCODE_RUNE_URL_SCHEME: "bharatcode-rust-preview",
    },
  )
}
console.log("Staged:", cwd)
