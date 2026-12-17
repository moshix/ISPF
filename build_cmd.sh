#!/bin/bash
# Builds only the terminal version of the editor, for this computer and Linux amd64, into dist/.
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "build_cmd.sh: $*" >&2; exit 1; }

case "${1:-}" in
  '') ;;
  -h|--help)
    cat <<'TEXT'
Usage: ./build_cmd.sh

Builds the terminal version into dist/, as single programs that need no Node.js:

  dist/ispf               for this computer
  dist/linux-amd64/ispf   for Linux amd64

Copy the one you need to a folder in your PATH, for example /usr/local/bin.
It also writes dist/ispf.mjs and dist/native, the same editor for an installed Node.js.

Building needs Node.js 22.12 or later, a C compiler, zig and, the first time, an
internet connection. ./build.sh builds the window version.
TEXT
    exit 0 ;;
  *) fail "unknown argument $1 (try --help)" ;;
esac

command -v node >/dev/null || fail "Node.js is missing (https://nodejs.org)"
command -v npm >/dev/null || fail "npm is missing"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' \
  || fail "Node.js 22.12 or later is needed, found $(node --version)"
command -v zig >/dev/null || fail "zig is missing; it compiles the two small helper programs for Linux (macOS: brew install zig)"

if [ ! -x node_modules/.bin/esbuild ] || [ ! -x node_modules/.bin/tsc ] || [ ! -d node_modules/postject ]; then
  npm ci
fi
. scripts/source-tree.sh
rm -f dist/.source
built=$(source_tree)
npm run --silent typecheck
npm run --silent build
node scripts/standalone.mjs
# For release.sh. Files that changed during the build may or may not be in it, so then nothing is recorded.
if [ -n "$built" ] && [ "$(source_tree)" = "$built" ]; then echo "$built" > dist/.source; fi

echo
echo "$(dist/ispf --version) is ready. Start it with: $PWD/dist/ispf"
echo "For Linux amd64, copy dist/linux-amd64/ispf to that computer."
