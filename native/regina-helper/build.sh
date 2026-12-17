#!/bin/sh
# Builds the REXX helper: build.sh <output file> [zig target]
# Without a target it uses the local C compiler; with one it cross-compiles with zig.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
target=${2:-}
mkdir -p "$(dirname "$out")"
flags="-O2 -Wall -Wextra -Wno-unused-parameter"
libs=""
case "$target-$(uname)" in
  *linux*|-Linux) libs="-ldl -lpthread" ;;
esac
if [ -z "$target" ]; then
  # shellcheck disable=SC2086
  ${CC:-cc} $flags -o "$out" "$here/helper.c" $libs
else
  # Rosetta, which runs amd64 containers on Macs with Apple chips, refuses this small
  # program ("bss_size overflow") when it has the linker's read-only relocation segment.
  case "$target" in *linux*) flags="$flags -Wl,-z,norelro" ;; esac
  # shellcheck disable=SC2086
  zig cc -target "$target" $flags -s -o "$out" "$here/helper.c" $libs
fi
