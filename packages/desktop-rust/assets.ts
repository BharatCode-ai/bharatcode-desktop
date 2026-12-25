// Build-only, in an empty staging directory. Nothing gets installed globally.
// Both platforms use the exact same 2.6.1 backend and pinned Browse release.
import path from "node:path"
import { chmod, copyFile, cp, mkdir, mkdtemp } from "node:fs/promises"
import { pins, release, verifyDigest } from "./pins"

const [bin, resources, cache] = process.argv.slice(2).map((v) => path.resolve(v))
if (!bin || !resources || !cache) throw Error("Specify runtime, resources and build cache directories")
const win = process.platform === "win32"
if (!(win && process.arch === "x64") && !(process.platform === "darwin" && process.arch === "arm64"))
  throw Error("This preview supports Windows x64 and macOS arm64")
const pin = win ? pins.windows : pins.mac
await mkdir(cache, { recursive: true })
const stage = await mkdtemp(path.join(cache, "stage-"))
async function run(cmd: string[], cwd = stage, env = process.env) {
  const worker = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" })
  if (await worker.exited) throw Error(path.basename(cmd[0]) + " failed")
}

async function download(name: string, url: string, hash: string) {
  const file = path.join(cache, name)
  if (!(await Bun.file(file).exists()))
    await run([
      win ? "curl.exe" : "curl",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "-fsSL",
      "--retry",
      "3",
      "--max-time",
      "240",
      url,
      "-o",
      file,
    ])
  await verifyDigest(file, hash)
  return file
}

const archiveName = "opencode-" + pin.target + ".zip"
const zip = await download(
  archiveName,
  "https://github.com/anomalyco/opencode/releases/download/v" + release + "/" + archiveName,
  pin.archive,
)
const upstream = path.join(stage, "opencode" + pin.ext)
await run(["tar", "-xf", zip, "opencode" + pin.ext])
await verifyDigest(upstream, pin.binary)
const server = path.join(bin, "bharatcode-server" + pin.ext)
await copyFile(upstream, server)
await chmod(server, 0o755)

const sha = (await Bun.file(path.join(import.meta.dir, "../desktop/browse-source.sha")).text()).trim()
if (sha !== pins.browse.revision) throw Error("Review the new Browse revision before shipping it")
const archive = await download(
  "browse.tar.gz",
  "https://codeload.github.com/BharatCode-ai/browse/tar.gz/" + sha,
  pins.browse.archive,
)
await run(["tar", "-xzf", archive])
const source = path.join(stage, "browse-" + sha)
const cli = path.join(source, "cli")
// Use npm solely to obtain the platform Bun executable, not an install script.
const runtime = path.join(stage, "buntarget")
await mkdir(runtime)
const args = [
  "install",
  "--prefix",
  runtime,
  "--no-audit",
  "--no-fund",
  "--no-save",
  "--ignore-scripts",
  pin.bun + "@1.4.4",
]
if (win) await run(["node", path.join(path.dirname(Bun.which("npm.cmd")!), "node_modules/npm/bin/npm-cli.js"), ...args])
else await run(["npm", ...args])
const bun = path.join(runtime, "node_modules", pin.bun, "bin", "bun" + pin.ext)
const env = {
  ...process.env,
  PATH: path.dirname(bun) + path.delimiter + process.env.PATH,
  OPENCODE_BROWSER_STORE_ID: pins.browse.store,
  OPENCODE_BROWSER_BUILD: "2026-12-25T11:00:00.000Z",
}
for (const cwd of [source, cli]) await run([bun, "install", "--frozen-lockfile"], cwd, env)
await run([bun, "run", "build"], source, env)
await run([bun, "script/compile.ts", pin.browse], cli, env)
const relay = path.join(bin, "browse" + pin.ext)
await copyFile(path.join(cli, "dist-bin", "browse-" + pin.browse, "bin", "browse" + pin.ext), relay)
await chmod(relay, 0o755)
await copyFile(path.join(source, "LICENSE"), path.join(resources, "LICENSE-Browse"))
await cp(path.join(source, "dist"), path.join(resources, "Browse-Extension"), {
  recursive: true,
  errorOnExist: true,
  force: false,
})
