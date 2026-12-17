#!/bin/bash
# Builds only the terminal version of the editor, for this computer, into dist/.
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "build_cmd.sh: $*" >&2; exit 1; }

case "${1:-}" in
  '') ;;
  -h|--help)
    cat <<'TEXT'
Usage: ./build_cmd.sh

Builds the terminal version for this computer into dist/:

  dist/ispf.mjs           the editor
  dist/native/ispf-rexx   runs REXX macros
  dist/native/ispf-pty    runs commands and shells in option 6

Start it with: node dist/ispf.mjs [file]
Needs Node.js 22.12 or later and a C compiler. ./build.sh builds the window version.
TEXT
    exit 0 ;;
  *) fail "unknown argument $1 (try --help)" ;;
esac

command -v node >/dev/null || fail "Node.js is missing (https://nodejs.org)"
command -v npm >/dev/null || fail "npm is missing"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' \
  || fail "Node.js 22.12 or later is needed, found $(node --version)"

if [ ! -x node_modules/.bin/esbuild ] || [ ! -x node_modules/.bin/tsc ]; then
  npm ci
fi
npm run --silent typecheck
npm run --silent build

echo
echo "$(node dist/ispf.mjs --version) is ready. Start it with: node $PWD/dist/ispf.mjs"
echo "For a command named ispf, run once: npm link"
