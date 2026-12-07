#!/usr/bin/env bash
# Release the version in package.json: run the checks, tag v<version> on this commit and push
# the tag. The Release workflow then builds and publishes @jorotodorovv/agenthaul to GitHub
# Packages. Bump "version" in package.json (and commit it on main) first.
set -euo pipefail
cd "$(dirname "$0")/.."

version="$(node -p 'require("./package.json").version')"
tag="v${version}"
[ -z "$(git status --porcelain)" ] || { echo "Working tree is not clean." >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "Release from main." >&2; exit 1; }
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "Push main first (HEAD differs from origin/main)." >&2; exit 1; }
git rev-parse -q --verify "refs/tags/${tag}" >/dev/null && { echo "Tag ${tag} already exists; bump the version." >&2; exit 1; }

bun install --frozen-lockfile
bun run typecheck
bun test test/
bun run build

git tag -a "${tag}" -m "agenthaul ${tag}"
git push origin "refs/tags/${tag}"
echo "Pushed ${tag}; the Release workflow publishes @jorotodorovv/agenthaul@${version}."
