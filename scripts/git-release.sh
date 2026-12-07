#!/usr/bin/env bash
# Tag a release that installs straight from git: the tag points at a commit on top of main
# that also contains the built dist/, so `bun add git+ssh://git@github.com/<owner>/agenthaul.git#vX.Y.Z`
# gets a ready package (bin, types) without a build step on the consumer's side.
#
#   scripts/git-release.sh            tag v<version from package.json> and push it
#   scripts/git-release.sh --dry-run  build and create the tag locally only
set -euo pipefail
cd "$(dirname "$0")/.."

dry=false
[ "${1:-}" = "--dry-run" ] && dry=true
version="$(node -p 'require("./package.json").version')"
tag="v${version}"

[ -z "$(git status --porcelain)" ] || { echo "Working tree is not clean." >&2; exit 1; }
git rev-parse -q --verify "refs/tags/${tag}" >/dev/null && { echo "Tag ${tag} already exists." >&2; exit 1; }

bun install --frozen-lockfile
bun run typecheck
bun test test/
bun run build

base="$(git rev-parse HEAD)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Build the release commit in a throwaway index, so the working tree and branch stay untouched.
export GIT_INDEX_FILE="${tmp}/index"
git read-tree "$base"
git add -f dist
tree="$(git write-tree)"
unset GIT_INDEX_FILE
commit="$(git commit-tree "$tree" -p "$base" -m "release: ${tag} (with dist)")"
git tag -a "$tag" "$commit" -m "agenthaul ${tag}"
echo "Tagged ${tag} at ${commit} (main ${base} + dist/)."

if ! $dry; then
  git push origin "refs/tags/${tag}"
  echo "Pushed ${tag}."
fi
