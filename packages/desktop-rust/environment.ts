import path from "node:path"

export function isolated(root: string, database?: string, inheritProfile = false) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(OPENCODE_|BHARATCODE_|RUNE_|XDG_)/i.test(name)),
  )
  return {
    ...env,
    ...(inheritProfile
      ? {
          XDG_DATA_HOME: process.env.XDG_DATA_HOME,
          XDG_STATE_HOME: process.env.XDG_STATE_HOME,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        }
      : {
          HOME: root,
          USERPROFILE: root,
          APPDATA: path.join(root, "roaming"),
          LOCALAPPDATA: path.join(root, "local"),
          OPENCODE_TEST_HOME: root,
        }),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    OPENCODE_CLIENT: "desktop",
    BHARATCODE_PRODUCT_POLICY: "shipped",
    BHARATCODE_CHANNEL: "prod",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DB: database ?? path.join(root, "bharatcode.db"),
    RUNE_DIRS_ROOT: path.join(root, "rune"),
  }
}
