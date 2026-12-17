# Used by build.sh and build_cmd.sh.

# The git tree of the files as they are now, committed or not. release.sh compares it with
# the commit it publishes. A copy of the index leaves the user's staged changes alone.
source_tree() (
  index=$(mktemp -d)
  trap 'rm -rf "$index"' EXIT
  cp "$(git rev-parse --git-path index)" "$index/index" 2>/dev/null || exit 0
  export GIT_INDEX_FILE="$index/index"
  git add -A 2>/dev/null && git write-tree 2>/dev/null || true
)
