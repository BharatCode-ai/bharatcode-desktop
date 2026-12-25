#!/bin/bash
# Only on the clean signing runner. Never execute the incoming app here.
set -euo pipefail
set +x
umask 077
cd "$(dirname "$0")"
: "${CSC_LINK:?}" "${CSC_KEY_PASSWORD:?}" "${APPLE_KEY_CONTENT:?}" "${APPLE_API_KEY_ID:?}" "${APPLE_API_ISSUER:?}"
app="$RUNNER_TEMP/BharatCode Rust Preview.app"
helper="$app/Contents/Helpers"
native="$helper/BharatCode Rust Preview.app"
archive="$RUNNER_TEMP/incoming/preview.tgz"
test "$(shasum -a 256 "$archive" | cut -d' ' -f1)" = "$BUILD_HASH"
tar xzf "$archive" -C "$RUNNER_TEMP" 'BharatCode Rust Preview.app'
test -z "$(find "$app" -type l -print -quit)"
test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = ai.bharatcode.desktop.preview.launcher
test "$(plutil -extract CFBundleIdentifier raw "$native/Contents/Info.plist")" = ai.bharatcode.desktop.preview
codesign --verify --deep --strict "$app"

work="$(mktemp -d "$RUNNER_TEMP/preview-sign.XXXXXX")"
keychain="$work/preview.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -f "$work/signing.p12" "$work/AuthKey.p8"
}
trap cleanup EXIT
cd "$work"
node -e '
  const fs = require("node:fs")
  const key = process.env.APPLE_KEY_CONTENT.trim()
  const pem = Buffer.from(key, key.includes("BEGIN PRIVATE KEY") ? "utf8" : "base64")
  require("node:crypto").createPrivateKey(pem)
  const cert = process.env.CSC_LINK.replace(/^data:[^;]+;base64,/, "").trim()
  if (!/^[A-Za-z0-9+/=\s]+$/.test(cert)) throw Error("Expected the repository Developer ID certificate")
  fs.writeFileSync("AuthKey.p8", pem, {flag:"wx", mode:0o600})
  fs.writeFileSync("signing.p12", Buffer.from(cert,"base64"), {flag:"wx", mode:0o600})
'
unset APPLE_KEY_CONTENT CSC_LINK
password="$(openssl rand -hex 32)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 1800 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import signing.p12 -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign >/dev/null
unset CSC_KEY_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
unset password
# codesign resolves identities through the user search list on macOS 26.
# This is a fresh hosted signing VM; only expose its temporary keychain.
security list-keychains -d user -s "$keychain"
identity="$(security find-identity -v -p codesigning "$keychain" | awk '/Developer ID Application:/ {print $2; exit}')"
test -n "$identity"
security find-identity -v -p codesigning | grep -F "$identity" >/dev/null
sign=(codesign --force --timestamp --sign "$identity" --options runtime)
"${sign[@]}" --entitlements "$GITHUB_WORKSPACE/packages/desktop-rust/macos/Audio.plist" "$native"
for bin in bharatcode-server browse; do
  "${sign[@]}" --entitlements "$GITHUB_WORKSPACE/packages/desktop-rust/macos/Runtime.plist" --identifier "ai.bharatcode.desktop.preview.$bin" "$helper/$bin"
done
"${sign[@]}" --entitlements "$GITHUB_WORKSPACE/packages/desktop-rust/macos/Runtime.plist" --identifier ai.bharatcode.desktop.preview.runtime "$helper/BharatCode-Preview"
"${sign[@]}" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
ditto -c -k --keepParent "$app" submitted.zip
xcrun notarytool submit submitted.zip --key AuthKey.p8 --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait --timeout 20m
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=2 "$app"
ditto -c -k --keepParent "$app" "$RUNNER_TEMP/BharatCode-Rust-Preview-Mac-arm64.zip"
shasum -a 256 "$RUNNER_TEMP/BharatCode-Rust-Preview-Mac-arm64.zip"
