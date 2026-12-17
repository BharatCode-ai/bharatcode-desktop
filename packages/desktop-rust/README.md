# BharatCode Rust Desktop preview

Local development only. Not an installer or an update. The native Rune window uses
OpenCode v2.6.1 (commit pinned in build.ts). Git exports just Desktop and its license;
the generated entry point retains the upstream allocators and calls our Rust launch
guard before running the client. The server is the BharatCode 1.15.52 TypeScript
server from this tree. No installed CLI, updater, or shared listening port is used.

Install the workspace's frozen Bun dependencies first. Use a short, local build path
outside the checkout with Git, tar, rustup (1.99.1), and native build tools. From
packages/desktop-rust on Windows:

```powershell
bun run build.ts G:\BharatCode-Rust-1217
bun run launch.ts G:\BharatCode-Rust-1217
```

The default run creates a new blank profile. To inspect a snapshot instead, close
stable first and run `bun run launch.ts G:\BharatCode-Rust-1217 --history`.
This is **not** a sandbox: the history server uses the existing Desktop environment,
including config, OAuth store and locks. It does not copy tokens or import a separate
CLI profile. The native app has its own root and only receives a per-run local server
password. The history bridge rejects non-GET requests. Database writes and migrations
target the copy. Previews retain sensitive snapshots under ~/.bharatcode-rust-preview;
do not upload or commit them. Each run is independent; there is no write-back.

Older V1-only sessions receive a display index in the snapshot. Text is displayed;
files and tools are represented by labels, not executed. Original message and part
records remain intact. Sessions with an existing V2 projection are not reindexed.

## Checks

```powershell
rustc +1.99.1 --edition 2024 --test src/preview.rs -o G:\BharatCode-Rust-1217\preview-test.exe
G:\BharatCode-Rust-1217\preview-test.exe
bun test bridge.test.ts profile.test.ts
# Optional: also open then close only the synthetic test window
$env:BC_NATIVE_TEST='G:\BharatCode-Rust-1217\target\debug\bharatcode-desktop.exe'
bun test bridge.test.ts
```

Tests use a temporary SQLite database and fake OAuth record. Native smoke asserts
actual JSON requests, not visual fidelity. Before rollout: verify installed sign-in,
token refresh and sign-out with a test account; resolve V2 settings, plugins, VCS
and Browse integration; test writable chat continuity, mixed histories, attachments,
tool cancellation and upgrades/rollback on Windows, macOS and Linux. Stable packaging,
signing, updater feeds and CLI are deliberately outside this preview.
