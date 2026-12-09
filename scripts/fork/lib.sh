# shellcheck shell=bash
# Shared by sync.sh and release.sh. The Mac runs release.sh under bash 3.2, so no bash 4 features.

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"

die() {
  echo "error: $*" >&2
  exit 1
}

step() {
  printf '\n==> %s\n' "$*"
}

require_commands() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || die "$name is not on PATH."
  done
}

require_linux_arm64() {
  [ "$(uname -s)" = "Linux" ] && [ "$(uname -m)" = "aarch64" ] ||
    die "This step runs in the dev container (Linux arm64). From the Mac: dev exec -- $*"
}

# Linux only. Upstream owns .devcontainer/, so the fork installs what it needs here instead.
require_apt_packages() {
  local missing=() package
  for package in "$@"; do
    dpkg -s "$package" >/dev/null 2>&1 || missing+=("$package")
  done
  [ "${#missing[@]}" -eq 0 ] && return 0
  step "Installing ${missing[*]}"
  { sudo -n apt-get update -qq && sudo -n apt-get install -y -qq "${missing[@]}" >/dev/null; } ||
    die "Could not install ${missing[*]}. Run: sudo apt-get install -y ${missing[*]}"
}

# Upstream tags go to their own ref namespace: fork release tags match v*-nightly.* too.
fetch_refs() {
  git -C "$repo_root" fetch --quiet origin
  git -C "$repo_root" fetch --quiet --no-tags "$UPSTREAM_URL" '+refs/tags/v*:refs/upstream-tags/v*'
}

# Prints the newest upstream nightly tag, limited to those merged into $1 when given.
newest_upstream_tag() {
  git -C "$repo_root" for-each-ref --format='%(refname:lstrip=2)' ${1:+--merged "$1"} refs/upstream-tags/ |
    node "$repo_root/scripts/fork/select-upstream-tag.ts"
}

# A worktree under .worktrees/ that skips the vendored .repos tree. Kept between runs so installs stay warm.
ensure_worktree() {
  local dir="$1" exclude
  [ -e "$dir/.git" ] && return 0
  exclude="$(git -C "$repo_root" rev-parse --path-format=absolute --git-path info/exclude)"
  grep -qx '/.worktrees/' "$exclude" 2>/dev/null || echo '/.worktrees/' >>"$exclude"
  git -C "$repo_root" worktree add --quiet --no-checkout --detach "$dir" origin/main
  git -C "$dir" sparse-checkout set --no-cone '/*' '!/.repos/'
  git -C "$dir" reset --quiet --hard
}

# Detaches the worktree at $2 and drops every untracked file except installs and Rust builds.
reset_worktree() {
  local dir="$1" ref="$2"
  ensure_worktree "$dir"
  git -C "$dir" checkout --quiet --force --detach "$ref"
  git -C "$dir" clean -ffdxq -e node_modules -e target
}
