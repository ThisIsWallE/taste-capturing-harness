#!/usr/bin/env bash
# Commit everything, push to main and wait for the Vercel production deploy.
# Vercel posts a "Vercel" commit status to GitHub, so waiting needs only `gh`.
#   scripts/ship-main.sh "Commit message"   (message only needed when there are changes)
set -euo pipefail
PROD_URL="https://taste-capturing-harness.vercel.app"
msg="${1:-}"
cd "$(git rev-parse --show-toplevel)"

branch=$(git branch --show-current)
[ "$branch" = main ] || { echo "✗ on '$branch', not main"; exit 1; }

if [ -n "$(git status --porcelain)" ]; then
  [ -n "$msg" ] || { echo "✗ uncommitted changes but no commit message"; exit 1; }
  git add -A
  # TODO(human): refuse to commit files that must not be published (see .gitignore notes in the README)
  git commit -q -m "$msg"
fi

git fetch -q origin main
[ "$(git rev-list --count HEAD..origin/main)" = 0 ] || { echo "✗ origin/main has commits you don't have: pull first"; exit 1; }
if [ "$(git rev-list --count origin/main..HEAD)" = 0 ]; then echo "· nothing new to push"; else git push -q origin main; fi

sha=$(git rev-parse HEAD)
repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "→ ${sha:0:7} on main, waiting for Vercel…"
state=""
for _ in $(seq 1 60); do
  line=$(gh api "repos/$repo/commits/$sha/statuses" --jq '[.[] | select(.context == "Vercel")][0] | "\(.state) \(.target_url)"' 2>/dev/null || true)
  state=${line%% *}; url=${line#* }
  case "$state" in
    success) echo "✓ live: $PROD_URL  (build: $url)"; exit 0 ;;
    failure|error) echo "✗ Vercel $state: $url"; exit 1 ;;
  esac
  sleep 5
done
echo "✗ no result after 5 min (last state: ${state:-none})"; exit 1
