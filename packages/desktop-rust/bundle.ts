import path from "node:path"
import { digest } from "./pins"
const [folder, target] = process.argv.slice(2)
if (!folder || (target !== "bun-windows-x64" && target !== "bun-darwin-arm64"))
  throw new Error("Specify output folder and target")
// The Windows 1.3.14 runtime can expire spawnSync's timeout against time
// spent idle *before* launching the credential helper. Never ship that runtime.
if (target === "bun-windows-x64" && Bun.version !== "1.5.0")
  throw new Error("Bundle the Windows preview with Bun 1.5.0 (standalone binary; leave the workspace pin alone).")
const result = await Bun.build({
  entrypoints: [path.join(import.meta.dir, "preview.ts")],
  tsconfig: path.join(import.meta.dir, "../opencode/tsconfig.json"),
  conditions: ["bun", "node"],
  external: ["node-gyp"],
  target: "bun",
  splitting: true,
  minify: true,
  compile: {
    target,
    outfile: path.resolve(folder, "BharatCode-Preview" + (target === "bun-windows-x64" ? ".exe" : "")),
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadTsconfig: false,
    autoloadPackageJson: false,
    execArgv: ["--use-system-ca", "--"],
  },
  define: {
    PREVIEW_WINDOW_DIGEST: JSON.stringify(
      target === "bun-windows-x64" ? await digest(path.resolve(folder, "bharatcode-desktop.exe")) : "",
    ),
    PREVIEW_BROWSE_DIGEST: JSON.stringify(
      target === "bun-windows-x64" ? await digest(path.resolve(folder, "browse.exe")) : "",
    ),
    OPENCODE_VERSION: JSON.stringify("1.15.52-preview"),
    OPENCODE_CHANNEL: JSON.stringify("prod"),
    OPENCODE_MODELS_DEV: "{}",
    FFF_LIBC: JSON.stringify("gnu"),
  },
})
if (!result.success) throw new AggregateError(result.logs)
