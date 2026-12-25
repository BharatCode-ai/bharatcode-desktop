import { homedir } from "node:os"
import path from "node:path"
import { desktop, snapshot, privateRoot } from "./profile"
import { isolated } from "./environment"

const args = process.argv.slice(2)
const history = args.includes("--history")
const [base, ...other] = args.filter((arg) => arg !== "--history")
if (base?.startsWith("-") || other.length) throw new Error("Usage: bun launch.ts [BUILD_DIR] [--history]")
const binary = path.resolve(
  base || path.join(import.meta.dir, ".build"),
  "target/debug",
  process.platform === "win32" ? "bharatcode-desktop.exe" : "bharatcode-desktop",
)
if (!(await Bun.file(binary).exists())) throw new Error("Build the Rust preview first.")
const parent = path.join(homedir(), ".bharatcode-rust-preview")
const root = history ? (await snapshot(desktop().database, parent)).root : await privateRoot(parent)
console.log(history ? "Read-only Desktop history snapshot:" : "Isolated blank profile:", root)
const service = Bun.spawn(
  [process.execPath, path.join(import.meta.dir, "comparison.ts"), binary, history ? "history" : "blank"],
  {
    cwd: root,
    env: isolated(root, undefined, history),
    stdout: "inherit",
    stderr: "inherit",
  },
)
process.exit(await service.exited)
