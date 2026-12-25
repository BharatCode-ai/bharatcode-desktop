#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
test "$(bun --version)" = 1.3.14
: "${RUNNER_TEMP:?}"
input="$RUNNER_TEMP/native/native.tgz"
app="$RUNNER_TEMP/BharatCode Rust Preview.app"
runtime="$app/Contents/Helpers"
native="$runtime/BharatCode Rust Preview.app"
test ! -e "$app"
# Only reuse the exact successful build from rust-preview-native.yml.
test "$(shasum -a 256 "$input" | cut -d' ' -f1)" = 33e6ae668ae6a61325862ccf7ecdbbbe0464823abd6c4c6d0d48b8e02f774e62
tar xzf "$input" -C "$RUNNER_TEMP/native" LICENSE bharatcode-desktop
test "$(shasum -a 256 "$RUNNER_TEMP/native/bharatcode-desktop" | cut -d' ' -f1)" = 95b9f991b4df652244c232ba202f465074ce257ff77531f05a8f5fd722a3b472

bundle() {
  local contents="$1/Contents" plist="$1/Contents/Info.plist"
  mkdir -p "$contents/MacOS" "$contents/Resources"
  plutil -create xml1 "$plist"
  plutil -insert CFBundlePackageType -string APPL "$plist"
  plutil -insert CFBundleName -string 'BharatCode Rust Preview' "$plist"
  plutil -insert CFBundleDisplayName -string 'BharatCode Rust Preview' "$plist"
  plutil -insert CFBundleIdentifier -string "$2" "$plist"
  plutil -insert CFBundleExecutable -string "$3" "$plist"
  plutil -insert CFBundleIconFile -string 'BharatCode.icns' "$plist"
  plutil -insert CFBundleShortVersionString -string '0.2.0' "$plist"
  plutil -insert CFBundleVersion -string "${GITHUB_RUN_NUMBER:-1}" "$plist"
  plutil -insert LSMinimumSystemVersion -string '13.0' "$plist"
  plutil -insert NSHighResolutionCapable -bool YES "$plist"
  plutil -insert NSMicrophoneUsageDescription -string 'When you choose Dictate, BharatCode records your voice and sends the finished recording for transcription.' "$plist"
  plutil -insert NSPrincipalClass -string NSApplication "$plist"
  cp ../desktop/icons/dev/icon.icns "$contents/Resources/BharatCode.icns"
}
bundle "$app" ai.bharatcode.desktop.preview.launcher Launcher
plutil -insert LSUIElement -bool YES "$app/Contents/Info.plist"
bundle "$native" ai.bharatcode.desktop.preview bharatcode-desktop
install -m 755 "$RUNNER_TEMP/native/bharatcode-desktop" "$native/Contents/MacOS/bharatcode-desktop"
cp "$RUNNER_TEMP/native/LICENSE" "$app/Contents/Resources/LICENSE-OpenCode"
xcrun swiftc -swift-version 5 -O -target arm64-apple-macos13.0 macos/Launcher.swift -o "$app/Contents/MacOS/Launcher"
bun run bundle.ts "$runtime" bun-darwin-arm64
bun run assets.ts "$runtime" "$app/Contents/Resources" "$RUNNER_TEMP/preview-inputs"
cp PREVIEW.txt "$app/Contents/Resources/PREVIEW.txt"
plutil -lint "$app/Contents/Info.plist" "$native/Contents/Info.plist" macos/Runtime.plist macos/Audio.plist
for bin in "$native/Contents/MacOS/bharatcode-desktop" "$runtime/BharatCode-Preview" "$runtime/bharatcode-server" "$runtime/browse" "$app/Contents/MacOS/Launcher"; do
  test -x "$bin"
  test "$(lipo -archs "$bin")" = arm64
done
# Exercise the same hardened runtime and entitlements before release signing.
codesign --force --sign - --options runtime --entitlements macos/Audio.plist "$native"
for bin in bharatcode-server browse; do
  codesign --force --sign - --options runtime --entitlements macos/Runtime.plist --identifier "ai.bharatcode.desktop.preview.$bin" "$runtime/$bin"
done
codesign --force --sign - --options runtime --entitlements macos/Runtime.plist --identifier ai.bharatcode.desktop.preview.runtime "$runtime/BharatCode-Preview"
codesign --force --sign - --options runtime "$app"
codesign --verify --deep --strict --verbose=2 "$app"
