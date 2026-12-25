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
test "$(shasum -a 256 "$input" | cut -d' ' -f1)" = 764b153a4b8f7f0ebbb40800d2d526b54c1886453965fca814bc51ab28a134de
tar xzf "$input" -C "$RUNNER_TEMP/native" LICENSE bharatcode-desktop
test "$(shasum -a 256 "$RUNNER_TEMP/native/bharatcode-desktop" | cut -d' ' -f1)" = d0afad9979814b8e9c885ed75f559cbe9daa5bcd46710f671c03771ffd10f1da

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
  plutil -insert CFBundleShortVersionString -string '0.1.0' "$plist"
  plutil -insert CFBundleVersion -string "${GITHUB_RUN_NUMBER:-1}" "$plist"
  plutil -insert LSMinimumSystemVersion -string '13.0' "$plist"
  plutil -insert NSHighResolutionCapable -bool YES "$plist"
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
plutil -lint "$app/Contents/Info.plist" "$native/Contents/Info.plist" macos/Runtime.plist
for bin in "$native/Contents/MacOS/bharatcode-desktop" "$runtime/BharatCode-Preview" "$app/Contents/MacOS/Launcher"; do
  test -x "$bin"
  test "$(lipo -archs "$bin")" = arm64
done
# Exercise the same hardened runtime and entitlements before release signing.
codesign --force --sign - --options runtime "$native"
codesign --force --sign - --options runtime --entitlements macos/Runtime.plist --identifier ai.bharatcode.desktop.preview.runtime "$runtime/BharatCode-Preview"
codesign --force --sign - --options runtime "$app"
codesign --verify --deep --strict --verbose=2 "$app"
