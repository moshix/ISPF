#!/bin/sh
# Builds the terminal helper: build.sh <output file> [zig target]
# Without a target it uses the local C compiler; with one it cross-compiles with zig.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
target=${2:-}
mkdir -p "$(dirname "$out")"
flags="-O2 -Wall -Wextra -Wno-unused-parameter"
if [ -z "$target" ]; then
  # shellcheck disable=SC2086
  ${CC:-cc} $flags -o "$out" "$here/helper.c"
else
  # shellcheck disable=SC2086
  zig cc -target "$target" $flags -s -o "$out" "$here/helper.c"
fi
