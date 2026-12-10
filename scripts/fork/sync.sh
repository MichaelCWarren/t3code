#!/usr/bin/env bash
# Merges the newest upstream nightly tag into main, by hand. Runs in the dev container.
# Usage: scripts/fork/sync.sh [--skip-checks]
#
# The merge happens on the fork-sync branch in .worktrees/fork-sync. If it conflicts, the script
# stops; resolve and commit there, then run it again and it picks up where it left off. Once the
# checks pass, it fast-forwards origin/main.
set -euo pipefail
# shellcheck source=scripts/fork/lib.sh
source "$(dirname "$0")/lib.sh"

skip_checks=false
case "${1:-}" in
  "") ;;
  --skip-checks) skip_checks=true ;;
  *) die "Usage: $0 [--skip-checks]" ;;
esac

require_linux_arm64 scripts/fork/sync.sh
require_commands git node vp
require_apt_packages libsecret-1-dev pkg-config build-essential

wt="$repo_root/.worktrees/fork-sync"
branch="fork-sync"

# Every merge is named after the newest upstream tag it brings in, so release notes can leave it out.
merge_or_stop() {
  local commit="$1" message base
  message="Merge upstream $(newest_upstream_tag "$commit")"
  step "$message"
  "$repo_root/scripts/fork/git-with-merge-drivers.sh" -C "$wt" merge --no-ff --no-edit -m "$message" "$commit" && return 0

  base="$(git -C "$repo_root" rev-parse "refs/upstream-tags/$(newest_upstream_tag origin/main)^{commit}")"
  cat >&2 <<EOF

The merge conflicts. Resolve these files in $wt:
$(git -C "$wt" diff --name-only --diff-filter=U | sed 's/^/  /')

Take upstream's side unless one of the fork's own changes must survive. The fork's changes are:
  git -C $wt diff $base origin/main

Then commit with: git -C $wt commit --no-edit
and run scripts/fork/sync.sh again.
EOF
  exit 1
}

check() {
  step "$1"
  shift
  (cd "$wt" && "$@")
}

step "Fetching origin and upstream tags"
fetch_refs
tag="$(newest_upstream_tag)"
[ -n "$tag" ] || die "No upstream nightly tag found."
tag_commit="$(git -C "$repo_root" rev-parse "refs/upstream-tags/$tag^{commit}")"

ensure_worktree "$wt"
if git -C "$wt" rev-parse -q --verify MERGE_HEAD >/dev/null; then
  die "A merge is still in progress in $wt. Resolve and commit it, then run this again."
fi
[ -z "$(git -C "$wt" status --porcelain)" ] ||
  die "$wt has uncommitted changes. Commit or discard them, then run this again."

if [ "$(git -C "$wt" symbolic-ref -q --short HEAD || true)" = "$branch" ] &&
  [ -n "$(git -C "$wt" rev-list -n 1 origin/main..HEAD)" ]; then
  echo "Continuing the sync on $branch."
  if ! git -C "$wt" merge-base --is-ancestor origin/main HEAD; then
    # Merging main into the branch would bury main's new commits behind a second parent, where
    # the release notes, which follow main's first parents, can't see them.
    previous="$(git -C "$wt" rev-parse HEAD)"
    echo "main moved since this sync began, so the sync is merged again on top of it. The earlier result is $previous."
    git -C "$wt" switch --quiet --force-create "$branch" origin/main
    merge_or_stop "$previous"
  fi
elif git -C "$repo_root" merge-base --is-ancestor "$tag_commit" origin/main; then
  echo "main already contains $tag."
  exit 0
else
  git -C "$wt" switch --quiet --force-create "$branch" origin/main
fi
git -C "$wt" merge-base --is-ancestor "$tag_commit" HEAD || merge_or_stop "$tag_commit"

step "Looking for conflict markers"
if git -C "$wt" grep -nE '^(<<<<<<<|>>>>>>>)( |$)'; then
  die "Conflict markers remain in the lines above."
fi

check "Installing dependencies" vp i

# The same checks .github/workflows/fork-checks.yml runs.
if [ "$skip_checks" = false ]; then
  check "Installing Electron" vp run --filter @t3tools/desktop ensure:electron
  check "Checking unused code" vp run knip:check
  check "Checking i18n catalogs" vp run i18n:check
  check "Lint and format" vp check
  check "Typecheck" vp run typecheck
  check "Building the desktop pipeline" vp run build:desktop
  check "Verifying the preload bundle" node apps/desktop/scripts/verify-preload-bundle.mjs
  check "Installing Chromium for web tests" node apps/web/node_modules/playwright/cli.js install --only-shell chromium
  check "Installing Chromium for server tests" node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium
  check "Tests" vp run --filter '!@t3tools/monorepo' test --retry=1
  check "Building the web client" vp run --filter @t3tools/web build
  check "Booting the built web client" node apps/web/scripts/verify-built-boot.ts
fi

step "Pushing $branch to main"
git -C "$wt" push origin "HEAD:refs/heads/main" ||
  die "The push was rejected, probably because main moved. Run this again to merge on top of it."
git -C "$repo_root" fetch --quiet origin main:main 2>/dev/null ||
  echo "Your local main was not fast-forwarded, because it is checked out or has its own commits. Pull it yourself."

echo
echo "main now contains $tag. To ship it, run scripts/fork/release.sh on the Mac."
