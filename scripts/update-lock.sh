#!/usr/bin/env bash
# Updates this repository's own package-lock.json, the one CI and Docker install from.
# In a checkout inside the shared workspace folder, npm writes the parent's lockfile instead,
# so the lockfile is made in a temporary copy that holds only the package files.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT

cd "$repo"
cp package.json package-lock.json "$work/"
[ ! -f .npmrc ] || cp .npmrc "$work/"
for file in packages/*/package.json; do
  mkdir -p "$work/$(dirname "$file")"
  cp "$file" "$work/$file"
done

cd "$work"
# npm 10 also accepts what it writes itself; it refuses some lockfiles written by npm 11.
export HUSKY=0
npx -y npm@10.9.8 install --package-lock-only --ignore-scripts --no-audit --no-fund
npx -y npm@10.9.8 ci --dry-run --ignore-scripts --no-audit --no-fund >/dev/null
npx -y npm@11.12.1 ci --dry-run --ignore-scripts --no-audit --no-fund >/dev/null
cp package-lock.json "$repo/package-lock.json"
echo "package-lock.json is up to date."
