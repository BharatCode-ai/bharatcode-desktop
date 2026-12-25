# BharatCode Rust Desktop 0.2.0 — private preview

See [PREVIEW.txt](PREVIEW.txt) for launch, sign-in and testing instructions.
This is a side-by-side preview on `rust-desktop`. It has its own app identity,
profile, backend and Browse relay. No release, updater feed, shell association,
system CLI, stable profile or CLI installation is replaced.

## Stack

- `build.ts` checks the upstream v2.6.1 commit before extracting the complete
  Rust Desktop workspace and license. `native.ts` stages the BharatCode overlay
  (account, Marketplace, Browse, dictation, log export, branding, no CLI install)
  and refuses ambiguous upstream edits. The real Rune window uses the upstream
  launch path, with Office enabled, behind a local-only startup guard.
- `assets.ts` stages the matching official v2.6.1 server from a digest-pinned
  archive and builds Browse from Desktop's pinned source. The server is the
  upstream TypeScript engine packaged as a private executable running
  `serve --stdio`, **not** a Rust rewrite of the server. It runs only as a child
  of the preview. The installed CLI and the old partial bridge are not used.
- `preview.ts` checks the adjacent binaries on Windows and the signed bundle on
  macOS. It owns browser launch; `service.ts` holds an exclusive preview lock,
  handles sign-in, one-time import and the lifetime of the window and backend.
  `engine.ts` starts a fresh, authenticated loopback service, rejects an unexpected
  version, anonymous access or an incomplete catalog, and never joins another
  service listening on a previously used port.
- `gateway.ts` uses the shipped BharatCode catalog and account code. The backend
  sees a per-launch proxy key, not a BharatCode access or refresh token. The proxy
  accepts only catalog model IDs and a fixed chat-completions route. No inherited
  providers or shell credentials are supplied. The server and terminal share a
  preview home. This is **not a filesystem sandbox**; tool operations on the
  selected project can change real files. Treat permissions accordingly.
- `preferences.ts` exposes authenticated, app-only account and integration
  controls. Marketplace and Browse changes apply on restart. Dictation uses
  audio held in memory and sends it after explicit Stop. Export Logs adds
  `bharatcode-backend.json` with a bounded list of event types, times and
  HTTP statuses, never request bodies or credentials.

## Data boundaries

`~/.bharatcode-rust-preview/desktop-v1` keeps the original preview login and
chat snapshot. A first-time preview signs in via PKCE. The stable Desktop
refresh token is never copied, rotated, logged out or linked to this preview.
A cancelled account switch leaves the previous credential intact. Switching
accounts doesn't switch the local chat store. Do not share the profile.

`history.ts` imports into a staged v2 database through the real session import
endpoint. Both existing sources are read-only, including committed WAL state.
Only the first import reconciles stable with the earlier preview: matching
turns are deduplicated, a longer continuation wins and divergent versions
are retained as separate chats. Legacy message parts take precedence over
old display projections. Existing local project folders and names, parents,
archived chats, inline attachments, tool results and paused/completed goals
are retained. External references aren't dereferenced. Interrupted tools are
marked interrupted, not executed. No grants, credentials, scheduled work,
startup commands or pending inputs are imported.

The destination is published as `desktop-v1/desktop-v2/bharatcode.db` only
after checking message identity/order, foreign keys, database integrity and
an empty inbox. A failed copy does not replace a working one. Subsequent
launches never re-import. Stable and preview don't sync on the same device
or between devices. `--check` runs against a disposable empty profile;
`--verify` imports/reuses the preview and reads a sample without sending chats.

## Local builds

Start with the workspace's frozen Bun install. Build in a short path outside
the checkout with Git, tar, rustup (1.99.1), native build tools, Node, npm and
curl. From this folder on Windows x64 (use a standalone Bun 1.5.0 here; the
older Windows Bun can time out a credential read after idling):

```powershell
$base = 'G:\BharatCode-Rust-Preview'
$out = Join-Path $base 'BharatCode-Rust-Preview-Windows-x64'
bun run build.ts $base
New-Item -ItemType Directory -Path $out
Copy-Item -LiteralPath "$base\target\debug\bharatcode-desktop.exe" -Destination $out
Copy-Item -LiteralPath (Get-ChildItem "$base\src-*\LICENSE" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName -Destination "$out\LICENSE-OpenCode"
bun run assets.ts $out $out "$base\inputs"
bun run bundle.ts $out bun-windows-x64
$env:BC_ENGINE_TEST = "$out\bharatcode-server.exe"
$env:BC_NATIVE_TEST = "$out\bharatcode-desktop.exe"
$env:BC_PACKAGED_TEST = "$out\BharatCode-Preview.exe"
bun test engine.test.ts profile.test.ts packaged-auth.test.ts events.test.ts bridge.test.ts
bun run archive-windows.ts $out
```

The native smoke opens disposable windows. Do not run concurrent sign-in
during packaged tests (loopback port 27182). Run the workspace TypeScript
check from `../opencode`: `bun typecheck -p ../desktop-rust/tsconfig.check.json`.
Tests with BC_*_TEST paths unset are skipped. `launch.ts`, `comparison.ts`,
`bridge.ts` and the old probe remain developer-only 1.x comparison fixtures;
they are **not** the preview launch path.

## Apple Silicon

The branch-only native workflow builds with the pinned Rust toolchain.
The opt-in `[mac-preview]` package workflow requires the pinned native run,
source tree hashes and archive/binary digests. It builds the accessory app,
backend and Browse. The workspace install uses its pinned Bun; packaging
and testing use standalone Bun 1.5.0 on both platforms so an interrupted
stream cannot wedge the older runtime during teardown. A separate signing
job verifies the tested bytes, signs with
Developer ID, notarizes, staples and checks Gatekeeper. Only the final
`BharatCode-Rust-Preview-Mac-arm64` artifact is for testing. Neither job
publishes a stable release. No Intel or Linux preview is produced here.
