import path from "node:path"
const [folder, target] = process.argv.slice(2)
if (!folder || (target !== "bun-windows-x64" && target !== "bun-darwin-arm64"))
  throw new Error("Specify output folder and target")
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
    OPENCODE_VERSION: JSON.stringify("1.15.52-preview"),
    OPENCODE_CHANNEL: JSON.stringify("prod"),
    OPENCODE_MODELS_DEV: "{}",
    FFF_LIBC: JSON.stringify("gnu"),
  },
})
if (!result.success) throw new AggregateError(result.logs)
