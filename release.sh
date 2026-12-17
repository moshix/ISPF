#!/bin/bash
# Creates a GitHub release of the current version from the packages in bin/.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'TEXT'
Usage: ./release.sh [--draft] [--build] [--dry-run] [--yes]

Creates the release v<version> on github.com, with the version of package.json
and the packages of that version in bin/.

  --draft     create a draft, which only you can see until you publish it
  --build     run ./build.sh all first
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

for tool in git gh node; do command -v "$tool" >/dev/null || fail "$tool is missing"; done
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
if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  fail "release $tag exists already; raise the version in package.json first"
fi
# An existing tag on another commit would give a release of the wrong code.
tagged=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | tail -1 | cut -f1)
[ -z "$tagged" ] || [ "$tagged" = "$commit" ] || fail "tag $tag is on another commit"

if [ -n "$build" ] && [ -z "$dry" ]; then ./build.sh all; fi

files=()
for system in mac linux win; do
  found=''
  for file in bin/*-"$version"-"$system"-*; do
    [ -f "$file" ] || continue
    case "$file" in *.blockmap|*.7z) continue ;; esac
    # Packages from before this commit may hold older code.
    [ "$(node -p 'Math.floor(require("fs").statSync(process.argv[1]).mtimeMs / 1000)' "$file")" -ge "$(git show -s --format=%ct HEAD)" ] \
      || echo "WARNING: $file is older than the last commit; --build makes it new" >&2
    files+=("$file")
    found=1
  done
  [ -n "$found" ] || fail "bin/ has no $system packages of version $version; run ./build.sh or use --build"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sums="$work/SHA256SUMS.txt"
if command -v sha256sum >/dev/null; then (cd bin && sha256sum "${files[@]#bin/}") > "$sums"
else (cd bin && shasum -a 256 "${files[@]#bin/}") > "$sums"; fi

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
