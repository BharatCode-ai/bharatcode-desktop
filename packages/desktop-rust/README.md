# BharatCode Rust Desktop preview

Internal preview only. Not an installer or an update. The native Rune window uses
OpenCode v2.6.1 (commit pinned in build.ts). Git exports just Desktop and its license;
the generated entry point retains the upstream allocators and calls our Rust launch
guard before running the client. The server is the BharatCode 1.15.52 TypeScript
server from this tree. No installed CLI, updater, or shared model service is used.

## Apple Silicon preview

On macOS 13 or later, extract the GitHub Actions artifact, then extract the
inner ZIP on the Mac. Open **BharatCode Rust Preview.app** directly. There is
no need to replace BharatCode in Applications or install a CLI. Complete the
browser login if prompted. Close the preview and hold Option while opening it
to choose a different account. The account must have coding access.

Use the Mac's own history for the test. A first launch copies the stable
profile; if you ran an earlier Rust preview, it reopens that copy. Windows
history does not sync. Check a harmless prompt in a new chat, quit, reopen
that chat, and ask a follow-up. Also check an imported chat and confirm the
composer returns to Send. Do not remove the profile to troubleshoot a launch.

`rust-preview-mac.yml` is branch-only and opt-in via `[mac-preview]` in
the commit subject. It reuses a pinned native build when its Rust inputs match,
tests the packaged login and native reads against disposable fixtures, then
signs and notarizes the verified bundle in a clean job. Update the native run
and hashes after a Rust source change or artifact expiry. Do not use the
intermediate tarball as the test download. Neither job publishes a release.

## Portable preview

See PREVIEW.txt for launch instructions. Build the native binary as below, then
run `bun run bundle.ts OUT bun-windows-x64` or `bun run bundle.ts OUT bun-darwin-arm64`
on the matching host. Use a standalone Bun 1.5.0 binary for the Windows bundle
(1.3.14 can time out a credential read immediately after idling). Leave the
workspace, CLI and Mac build on 1.3.14. Copy the native binary, platform starter,
instructions and licenses into OUT. On Windows, include both Start BharatCode.cmd
and Switch BharatCode account.cmd. Keep the Mac starter executable. For the
portable Mac fallback, include the intact opencode-desktop-mac-arm64.zip from
upstream v2.6.1 instead of the custom binary. The launcher checks hashes, extracts
privately with ditto and verifies codesign; the nested CLI stays dormant.

The first launch takes a one-time SQLite snapshot. Subsequent launches reuse it.
No stable auth.json is copied. Imported DB credentials, grants, sharing links and
pending inputs are stripped; original files and history remain in stable. The
launcher uses the shipped PKCE flow with the registered loopback callback, not
the installed app's protocol handler. Use --logout to clear the preview login or
--switch-account to replace it only after successfully verifying the next account.
--check uses an empty profile to verify server and public model discovery.
--verify imports/reuses the private preview and samples chats with GET requests,
without authenticating or sending message contents to a provider.

## Developer-only blank and read-only modes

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
Push-Location ../opencode
bun typecheck -p ../desktop-rust/tsconfig.check.json
Pop-Location
# Set this to the Windows launcher produced by bundle.ts; without it
# packaged-auth.test.ts is skipped. Run this with the standalone Windows Bun.
$env:BC_PACKAGED_TEST='G:\BharatCode-Rust-1217\win\BharatCode-Preview.exe'
bun test bridge.test.ts profile.test.ts events.test.ts packaged-auth.test.ts
# Optional: also open then close only the synthetic test window
$env:BC_NATIVE_TEST='G:\BharatCode-Rust-1217\target\debug\bharatcode-desktop.exe'
bun test bridge.test.ts
```

Tests use temporary SQLite databases, a local OAuth issuer and streaming model.
They check callback state, PKCE, delayed OAuth completion, account switching,
refresh, durable prompt retries, imported context and scratch chats. The local
bridge translates legacy session events to Rune prompt, inbox and execution
events. It observes coordinator activity until idle without resuming work;
tests cover multi-step replies, split UTF-8, idle reader cancellation, malformed
events, early failure and platform-specific subscription recovery text in history.
Do not sign in concurrently with the tests (port 27182). Native smoke asserts
actual JSON requests, not visual fidelity. Before rollout: verify installed sign-in,
token refresh and sign-out with a test account; resolve V2 settings, plugins, VCS
and Browse integration; test writable chat continuity, mixed histories, attachments,
tool cancellation and upgrades/rollback on Windows, macOS and Linux. Stable packaging,
signing, updater feeds and CLI are deliberately outside this preview.
