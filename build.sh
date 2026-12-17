#!/bin/bash
# Builds the desktop packages for macOS and Linux into bin/.
#
# Windows is switched off for now. To build it again, use the commented lines marked
# WINDOWS below, and the one in release.sh.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'TEXT'
Usage: ./build.sh [mac|linux|all]

  mac      dmg and zip for Apple silicon and Intel (needs macOS)
  linux    AppImage, deb and tar.gz for amd64
  all      everything above (default)

The results are in bin/, and packages of other versions there are deleted. The
macOS packages are not signed with a certificate, so macOS shows a warning when
they are first opened.

Needs Node.js 22.12 or later, npm, zig and, the first time, an internet connection.
Regina REXX is not included; the editor uses an installed copy.
TEXT
}

fail() { echo "build.sh: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

[ $# -le 1 ] || { usage >&2; exit 2; }
case "${1:-all}" in
  -h|--help) usage; exit 0 ;;
  # WINDOWS: mac|linux|windows) targets=$1 ;;
  mac|linux) targets=$1 ;;
  windows) fail "the Windows version is switched off for now (see the top of this script)" ;;
  all)
    # WINDOWS: targets="mac linux windows"
    targets="mac linux"
    if [ "$(uname)" != Darwin ]; then
      echo "NOTE: macOS packages can only be built on a Mac; they are skipped." >&2
      # WINDOWS: targets="linux windows"
      targets="linux"
    fi ;;
  *) usage >&2; exit 2 ;;
esac

step "Checking prerequisites"
command -v node >/dev/null || fail "Node.js is missing (https://nodejs.org)"
command -v npm >/dev/null || fail "npm is missing"
command -v zig >/dev/null || fail "zig is missing; it compiles the two small helper programs for each system (macOS: brew install zig)"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' \
  || fail "Node.js 22.12 or later is needed, found $(node --version)"
case " $targets " in
  *" mac "*)
    [ "$(uname)" = Darwin ] || fail "macOS packages can only be built on a Mac"
    for tool in codesign hdiutil; do command -v "$tool" >/dev/null || fail "$tool is missing"; done ;;
esac
echo "node $(node --version), zig $(zig version), targets: $targets"

if [ ! -x node_modules/.bin/electron-builder ] || [ ! -x node_modules/.bin/esbuild ] || [ ! -d node_modules/electron ]; then
  step "Installing dependencies"
  npm ci
fi

# The git tree of the files as they are now, committed or not. release.sh compares it with
# the commit it publishes. A copy of the index leaves the user's staged changes alone.
source_tree() (
  index=$(mktemp -d)
  trap 'rm -rf "$index"' EXIT
  cp "$(git rev-parse --git-path index)" "$index/index" 2>/dev/null || exit 0
  export GIT_INDEX_FILE="$index/index"
  git add -A 2>/dev/null && git write-tree 2>/dev/null || true
)
built=$(source_tree)

step "Checking types"
npm run --silent typecheck

step "Bundling"
npm run --silent build
node scripts/bundle-desktop.mjs

# helper <folder name used by electron-builder> <zig target> [suffix]
helper() {
  step "Compiling the REXX and terminal helpers for $1"
  sh native/regina-helper/build.sh "apps/desktop/dist/native/$1/ispf-rexx${3:-}" "$2"
  sh native/pty-helper/build.sh "apps/desktop/dist/native/$1/ispf-pty${3:-}" "$2"
}

# Without this, electron-builder would look for certificates in the keychain.
export CSC_IDENTITY_AUTO_DISCOVERY=false
package() {
  step "Packaging: $*"
  npx --no-install electron-builder --projectDir apps/desktop --config electron-builder.mjs --publish never "$@"
}

# Packages are built here and moved when they are complete, so a failed build keeps the earlier ones.
work=bin/.build
trap 'rm -rf "$work"' EXIT
rm -rf "$work"
mkdir -p "$work"

# finish <mac|linux|win>: replaces the earlier packages of one system with the new ones
finish() {
  ls "$work"/ispf-editor-*-"$1"-* >/dev/null 2>&1 || fail "no $1 packages were built"
  rm -f bin/ispf-editor-*-"$1"-* "bin/.source-$1"
  find "$work" -maxdepth 1 -type f -name "ispf-editor-*-$1-*" ! -name '*.blockmap' ! -name '*__uninstaller*' -exec mv {} bin/ \;
  # Files that changed during the build may or may not be in the packages: leave no record.
  if [ -n "$built" ] && [ "$(source_tree)" = "$built" ]; then echo "$built" > "bin/.source-$1"; fi
  rm -rf "$work"
  mkdir -p "$work"
}

for target in $targets; do
  case "$target" in
    mac)
      helper mac-arm64 aarch64-macos
      helper mac-x64 x86_64-macos
      package --mac --arm64 --x64
      for app in "$work"/mac-arm64/*.app "$work"/mac/*.app; do
        codesign --verify --deep --strict "$app" || fail "$app has no valid ad-hoc signature and would not start"
      done
      finish mac ;;
    linux)
      helper linux-x64 x86_64-linux-gnu.2.17
      package --linux --x64
      finish linux ;;
    # WINDOWS
    # windows)
    #   helper win-x64 x86_64-windows-gnu .exe
    #   # The installers need extra tools; a zip does not, so it is the fallback.
    #   if ! package --win nsis portable zip --x64; then
    #     echo "WARNING: the Windows installers could not be built here. Building only a zip." >&2
    #     rm -rf "$work"
    #     package --win zip --x64
    #   fi
    #   finish win ;;
  esac
done

# Packages of other versions, also of systems that were not built now. This runs only after
# every build above has worked, so a failed build never leaves bin/ without packages.
version=$(node -p 'require("./package.json").version')
for file in bin/ispf-editor-*; do
  case "$file" in
    "bin/ispf-editor-$version-"*) ;;
    bin/ispf-editor-[0-9]*) echo "Deleting package of another version: $file"; rm -f "$file" ;;
  esac
done

# Left over from older versions of this script.
rm -rf bin/mac bin/mac-arm64 bin/linux-unpacked bin/win-unpacked
rm -f bin/*.nsis.7z bin/*.blockmap bin/builder-debug.yml bin/builder-effective-config.yaml
step "Results"
find bin -maxdepth 1 -type f -name 'ispf-editor-*' -exec ls -lh {} + | awk '{ size = $5; sub(/^.*bin\//, "bin/"); printf "%8s  %s\n", size, $0 }'
