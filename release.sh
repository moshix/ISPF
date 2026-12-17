#!/bin/bash
# Creates a GitHub release of the current version from the packages in bin/ and the
# terminal programs in dist/.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'TEXT'
Usage: ./release.sh [--draft] [--build] [--dry-run] [--yes]

Creates the release v<version> on github.com, with the version of package.json,
the packages of that version in bin/, and the terminal version for macOS and
Linux amd64 from dist/.

  --draft     create a draft, which only you can see until you publish it
  --build     run ./build.sh all and ./build_cmd.sh first
  --dry-run   check everything and show what would happen, but change nothing
  --yes       do not ask before publishing

Needs git, the GitHub command gh (signed in with "gh auth login"), a github.com
remote named origin, and a commit that has been pushed to it.
TEXT
}

fail() { echo "release.sh: $*" >&2; exit 1; }

draft='' build='' dry='' yes=''
for arg in "$@"; do
  case "$arg" in
    --draft) draft=1 ;;
    --build) build=1 ;;
    --dry-run) dry=1 ;;
    --yes) yes=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

for tool in git gh node file tar; do command -v "$tool" >/dev/null || fail "$tool is missing"; done
version=$(node -p 'require("./package.json").version')
tag="v$version"

# The release must be made from exactly the code that is on GitHub.
url=$(git remote get-url origin 2>/dev/null) || fail "there is no git remote named origin"
# Takes owner/name out of https://github.com/owner/name.git and git@github.com:owner/name.git
repo=$(printf '%s\n' "$url" | sed -nE 's#^(https://([^@/]+@)?|ssh://git@|git@)github\.com[:/]([^/]+/[^/]+)$#\3#p' | sed 's/\.git$//')
[ -n "$repo" ] || fail "origin is not a github.com repository"
commit=$(git rev-parse --verify --quiet HEAD) || fail "there are no commits yet"
[ -z "$(git status --porcelain)" ] || fail "there are changes that are not committed (see git status)"
gh auth status --hostname github.com >/dev/null 2>&1 || fail "sign in first with: gh auth login"
gh api "repos/$repo/commits/$commit" --silent >/dev/null 2>&1 || fail "commit ${commit:0:7} is not on GitHub; run git push first"
if state=$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>/dev/null); then
  # An upload that failed leaves a draft behind.
  [ "$state" != true ] || fail "a draft of $tag exists already; publish it on github.com, or delete it with: gh release delete $tag --repo $repo"
  fail "release $tag exists already; raise the version in package.json first"
fi
# An existing tag on another commit would give a release of the wrong code.
tagged=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | tail -1 | cut -f1)
[ -z "$tagged" ] || [ "$tagged" = "$commit" ] || fail "tag $tag is on another commit"

if [ -n "$build" ] && [ -z "$dry" ]; then
  ./build.sh all
  ./build_cmd.sh
fi

# Stops unless the files of $1 were built from the code of this commit. $2 is the record that the
# build script wrote. Documentation may differ, because it is not in the files.
check_source() {
  local built stale
  built=$(cat "$2" 2>/dev/null) || built=''
  if [ -z "$built" ] || ! git diff --quiet "$built" "$commit" -- . ':!README.md' ':!docs' 2>/dev/null; then
    stale="$1 not built from commit ${commit:0:7}; use --build"
    # With --dry-run --build they would be built again, so this is not a problem.
    if [ -n "$dry" ] && [ -n "$build" ]; then echo "Note: ${stale%;*}; --build will replace them"; else fail "$stale"; fi
  fi
}

files=()
# WINDOWS: for system in mac linux win; do
for system in mac linux; do
  found=''
  for file in bin/*-"$version"-"$system"-*; do
    [ -f "$file" ] || continue
    case "$file" in *.blockmap|*.7z) continue ;; esac
    files+=("$file")
    found=1
  done
  [ -n "$found" ] || fail "bin/ has no $system packages of version $version; run ./build.sh or use --build"
  check_source "the $system packages in bin/ were" "bin/.source-$system"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The terminal version, one program for each system. An archive keeps it executable after a
# download, and is much smaller.
# The user name of whoever makes the release does not belong in it. GNU tar has other options.
if tar --version | grep -q GNU; then owner=(--owner=root:0 --group=root:0)
else owner=(--uid 0 --gid 0 --uname root --gname root); fi
for system in mac linux; do
  if [ "$system" = mac ]; then program=dist/ispf kind='Mach-O'; else program=dist/linux-amd64/ispf kind='ELF'; fi
  [ -f "$program" ] || fail "$program is missing; run ./build_cmd.sh or use --build"
  # dist/ispf is for the computer that built it, so on Linux it is not the macOS version.
  case "$(file -b "$program")" in
    *"$kind"*arm64*) arch=arm64 ;;
    *"$kind"*x86[-_]64*) arch=amd64 ;;
    *) fail "$program is not a program for $system; the macOS version can only be built on a Mac" ;;
  esac
  archive="$work/ispf-$version-$system-$arch.tar.gz"
  # Without this setting, tar on macOS adds its own extra files for attributes.
  COPYFILE_DISABLE=1 tar "${owner[@]}" -czf "$archive" -C "$(dirname "$program")" ispf
  files+=("$archive")
done
check_source "the terminal programs in dist/ were" dist/.source

sums="$work/SHA256SUMS.txt"
if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
for file in "${files[@]}"; do (cd "$(dirname "$file")" && "${sum[@]}" "$(basename "$file")"); done > "$sums"

echo "Release $tag of $repo, commit ${commit:0:7}${draft:+ (draft)}"
cut -c1-12,65- "$sums"
if [ -n "$dry" ]; then echo "Dry run: nothing was published."; exit 0; fi
if [ -z "$yes" ]; then
  read -r -p "Publish this on github.com? [y/N] " answer || answer=''
  case "$answer" in y|Y|yes|YES) ;; *) echo "Nothing was published."; exit 1 ;; esac
fi

# A draft first, published when every file has arrived, so nobody sees half a release.
gh release create "$tag" "${files[@]}" "$sums" --repo "$repo" --target "$commit" \
  --title "ISPF Editor $version" --generate-notes --draft
if [ -z "$draft" ]; then gh release edit "$tag" --repo "$repo" --draft=false; fi
