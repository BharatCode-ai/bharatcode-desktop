import { createHash } from "node:crypto"

export const release = "2.6.1"
export const pins = {
  windows: {
    target: "windows-x64",
    ext: ".exe",
    archive: "68d8a74135a13192be7410fef08e1395fa6ed684e4df8287cb01505304fdac8c",
    binary: "721a50a74930e6a51b15b149e53d610bf3e6f85bad5f7db87ad357852f30a463",
    bun: "@oven/bun-windows-x64",
    browse: "windows-x64-baseline",
  },
  mac: {
    target: "darwin-arm64",
    ext: "",
    archive: "9e7a7088b10584442031523d6881a105f9b8cf290ff2dab3bb1f28ee1876c7b9",
    binary: "2acaa978bed7935411026d2bc7ccb99ba8cf3630f630bfffc6243ecced20b8d7",
    bun: "@oven/bun-darwin-aarch64",
    browse: "darwin-arm64",
  },
  browse: {
    revision: "3e8f2915ab382c2afa5f15fbaf5ca7f35a3c8d0c",
    archive: "64c224efad2f9f26f585eefba48303331bf198403fb447290046cc03c8ffc8e7",
    store: "hnibngjhajnicjcbdjggjepamojhkjjh",
  },
}

export async function digest(file: string) {
  const hash = createHash("sha256")
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
  return hash.digest("hex")
}

export async function verifyDigest(file: string, expected: string) {
  if ((await digest(file)) !== expected)
    throw new Error("Unsafe preview package. Extract a fresh copy of the full archive.")
}
