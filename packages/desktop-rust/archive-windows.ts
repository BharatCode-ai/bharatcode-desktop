import path from "node:path"
import { copyFile, lstat, readdir, realpath } from "node:fs/promises"
import { digest, pins, verifyDigest } from "./pins"

if (process.platform !== "win32" || process.arch !== "x64" || !process.argv[2])
  throw Error("Specify a Windows x64 preview staging directory.")
const root = await realpath(process.argv[2])
const name = path.basename(root)
if (name !== "BharatCode-Rust-Preview-Windows-x64") throw Error("Expected the designated preview folder")
const extras = ["PREVIEW.txt", "Start BharatCode.cmd", "Switch BharatCode account.cmd"]
const files = [
  "BharatCode-Preview.exe",
  "bharatcode-desktop.exe",
  "bharatcode-server.exe",
  "browse.exe",
  "LICENSE-OpenCode",
  "LICENSE-Browse",
]
const top = new Set([...files, ...extras, "Browse-Extension"])
for (const entry of await readdir(root, { withFileTypes: true })) {
  if (
    !top.has(entry.name) ||
    entry.isSymbolicLink() ||
    !(entry.name === "Browse-Extension" ? entry.isDirectory() : entry.isFile())
  )
    throw Error("Unexpected entry in preview folder")
}
for (const item of files) {
  const stat = await lstat(path.join(root, item))
  if (!stat.isFile() || !stat.size) throw Error("Missing runtime file: " + item)
}
const extension = path.join(root, "Browse-Extension")
for (const entry of await readdir(extension, { recursive: true, withFileTypes: true })) {
  const ok = entry.isDirectory()
    ? /^(assets|icons|_locales|en)$/.test(entry.name)
    : entry.isFile() &&
      (/^[a-zA-Z0-9_.-]+\.(?:css|html|js|png|svg)$/.test(entry.name) ||
        ["manifest.json", "THIRD_PARTY_NOTICES.txt"].includes(entry.name))
  if (!ok) throw Error("Unexpected Browse resource: " + entry.name)
}
const manifest = await Bun.file(path.join(extension, "manifest.json")).json()
if (manifest.name !== "BharatCode Browse" || !manifest.key) throw Error("Unexpected Browse package")
await verifyDigest(path.join(root, "bharatcode-server.exe"), pins.windows.binary)
for (const item of extras) await copyFile(path.join(import.meta.dir, item), path.join(root, item))
const zip = name + ".zip"
const cwd = path.dirname(root)
if (
  await lstat(root + ".zip").then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
      return false
    },
  )
)
  throw Error("Refusing to replace an existing ZIP")
const check = Bun.spawn([path.join(root, "BharatCode-Preview.exe"), "--check"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
})
if (await check.exited) throw Error("Packaged server failed its check")
const tar = Bun.spawn(["tar.exe", "-a", "-cf", zip, name], { cwd, stderr: "inherit" })
if (await tar.exited) throw Error("Archive creation failed")
console.log(await digest(root + ".zip"), zip)
