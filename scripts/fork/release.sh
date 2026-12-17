#!/usr/bin/env bash
# Builds and publishes a fork release by hand: the self-signed macOS arm64 DMG and the linux-arm64
# CLI archive, the same assets .github/workflows/fork-release.yml shipped.
#
#   scripts/fork/release.sh [ref]        On the Mac. Runs every step below, the Linux ones through `dev exec`.
#   scripts/fork/release.sh linux [ref]  In the dev container. Picks the version, writes the notes, builds the JS
#                                        bundle and the CLI archive. Node downloads like the mac step's.
#   scripts/fork/release.sh mac          On the Mac. Packages and signs that bundle as the DMG. Node, pnpm, and Rust
#                                        download into ~/.cache/t3code-fork-release (FORK_TOOLCHAIN_DIR) and stay there.
#   scripts/fork/release.sh publish      Anywhere gh is signed in. Creates the release and points the update feed at it.
#
# ref defaults to origin/main, and a main that the newest release already ships is skipped. Naming a
# ref always builds it, so an older commit in main ships as a rollback with a newer version.
# Everything a step hands to the next goes in release/fork/.
# shellcheck disable=SC2153 # release.env sets the upper-case names.
set -euo pipefail
# shellcheck source=scripts/fork/lib.sh
source "$(dirname "$0")/lib.sh"

FORK_REPO="MichaelCWarren/t3code"
out="$repo_root/release/fork"
signing_dir="${FORK_SIGNING_DIR:-$HOME/t3code-fork-signing}"
toolchain="${FORK_TOOLCHAIN_DIR:-$HOME/.cache/t3code-fork-release}"

usage() {
  sed -n '/^# shellcheck/d; /^set /q; 2,$s/^# \{0,1\}//p' "$0"
}

# Sets SHA, VERSION, TAG, NAME, UPSTREAM_TAG, and the T3CODE_* build settings.
load_release_env() {
  [ -f "$out/release.env" ] ||
    die "No release is prepared. Run the linux step first: dev exec -- $repo_root/scripts/fork/release.sh linux"
  set -a
  # shellcheck source=/dev/null
  source "$out/release.env"
  set +a
}

public_config() {
  local value
  value="$(sed -n "s|^T3CODE_$1=||p" "$2/.env.example" | head -n 1)"
  [[ "$value" =~ ^[A-Za-z0-9._:/-]+$ ]] || die "T3CODE_$1 is missing or malformed in .env.example."
  printf '%s' "$value"
}

# Only what the desktop and CLI builds need, as CI installed it; the mobile apps alone take minutes.
# The Mac has no global vp, so it installs with pnpm and then uses the repo's own vp.
install_build_deps() {
  local filters="--filter=t3... --filter=@t3tools/web... --filter=@t3tools/desktop... --filter=@t3tools/scripts..."
  if [ "$(uname -s)" = "Darwin" ]; then
    # shellcheck disable=SC2086
    (cd "$1" && pnpm install --frozen-lockfile $filters)
    export PATH="$1/node_modules/.bin:$PATH"
  else
    # shellcheck disable=SC2086
    (cd "$1" && vp i $filters)
  fi
}

# The Node the release commit pins, because build-exe refuses any other. It stays in $toolchain and
# only this script's PATH sees it.
use_pinned_node() {
  local node_version os node_name
  node_version="$(sed -n 's/^ *"node": *"\([0-9.]*\)".*/\1/p' "$1" | head -n 1)"
  [ -n "$node_version" ] || die "Could not read the Node version from $1."
  case "$(uname -s)" in Darwin) os=darwin ;; *) os=linux ;; esac
  node_name="node-v$node_version-$os-arm64"
  mkdir -p "$toolchain"
  if [ ! -x "$toolchain/$node_name/bin/node" ]; then
    step "Downloading Node $node_version into $toolchain"
    curl -fsSL --retry 3 -o "$toolchain/$node_name.tar.gz" "https://nodejs.org/dist/v$node_version/$node_name.tar.gz"
    curl -fsSL --retry 3 "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" | grep " $node_name.tar.gz\$" |
      (cd "$toolchain" && sha256 -c -) || die "The Node download failed its checksum."
    tar -xzf "$toolchain/$node_name.tar.gz" -C "$toolchain"
    rm -f "$toolchain/$node_name.tar.gz"
  fi
  export PATH="$toolchain/$node_name/bin:$PATH"
  # usher's node shim runs the next node on PATH, so it goes back in front to keep builds in the queue.
  if [ -d /mnt/usher/shims ]; then export PATH="/mnt/usher/shims:$PATH"; fi
}

# Node, pnpm, and Rust for the Mac build, at the versions the release commit pins. Everything,
# download caches included, stays in $toolchain and only this script's PATH sees it, so deleting
# that folder removes it all.
use_mac_toolchain() {
  local package_json="$1" pnpm_version expected
  pnpm_version="$(sed -n 's/^ *"packageManager": *"pnpm@\([0-9.]*\)".*/\1/p' "$package_json")"
  [ -n "$pnpm_version" ] || die "Could not read the pnpm version from $package_json."
  mkdir -p "$toolchain/cache"
  use_pinned_node "$package_json"
  export npm_config_cache="$toolchain/cache/npm"

  if [ ! -x "$toolchain/pnpm-$pnpm_version/bin/pnpm" ]; then
    step "Installing pnpm $pnpm_version into $toolchain"
    npm install --silent --global --prefix "$toolchain/pnpm-$pnpm_version" "pnpm@$pnpm_version"
  fi
  export PATH="$toolchain/pnpm-$pnpm_version/bin:$PATH"

  export RUSTUP_HOME="$toolchain/rustup" CARGO_HOME="$toolchain/cargo"
  if [ ! -x "$CARGO_HOME/bin/cargo" ]; then
    step "Installing Rust into $toolchain"
    curl -fsSL --retry 3 -o "$toolchain/rustup-init" https://static.rust-lang.org/rustup/dist/aarch64-apple-darwin/rustup-init
    expected="$(curl -fsSL --retry 3 https://static.rust-lang.org/rustup/dist/aarch64-apple-darwin/rustup-init.sha256 | cut -d' ' -f1)"
    [ "$(shasum -a 256 "$toolchain/rustup-init" | cut -d' ' -f1)" = "$expected" ] || die "The rustup download failed its checksum."
    chmod +x "$toolchain/rustup-init"
    "$toolchain/rustup-init" -y --quiet --no-modify-path --profile minimal --default-toolchain stable
    rm -f "$toolchain/rustup-init"
  fi
  export PATH="$CARGO_HOME/bin:$PATH"

  export pnpm_config_store_dir="$toolchain/cache/pnpm-store" pnpm_config_cache_dir="$toolchain/cache/pnpm"
  export ELECTRON_CACHE="$toolchain/cache/electron" electron_config_cache="$toolchain/cache/electron"
  export ELECTRON_BUILDER_CACHE="$toolchain/cache/electron-builder" XDG_CACHE_HOME="$toolchain/cache"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

build_linux() {
  local ref="${1:-}"
  local wt="$repo_root/.worktrees/fork-release-linux"
  local work="$out/work"
  require_linux_arm64 "$repo_root/scripts/fork/release.sh linux $ref"
  require_commands git node vp cargo gh
  # The archive ships libatomic.so.1 and points t3's RUNPATH at it.
  require_apt_packages patchelf libatomic1

  step "Fetching origin and upstream tags"
  fetch_refs
  local sha
  sha="$(git -C "$repo_root" rev-parse --verify "${ref:-origin/main}^{commit}")"
  git -C "$repo_root" merge-base --is-ancestor "$sha" origin/main ||
    die "$sha is not in main. Fork releases only ship commits that are in main."

  rm -rf "$out"
  mkdir -p "$work"
  git -C "$repo_root" for-each-ref --merged "$sha" --format='%(refname:lstrip=2)' refs/upstream-tags >"$work/upstream-tags.txt"
  git -C "$repo_root" ls-remote --tags --refs origin | sed -n 's|^[0-9a-f]*[[:space:]]*refs/tags/||p' >"$work/fork-tags.txt"

  local previous_tag previous_sha=""
  previous_tag="$(node "$repo_root/scripts/fork/select-upstream-tag.ts" <"$work/fork-tags.txt")"
  if [ -n "$previous_tag" ]; then
    previous_sha="$(git -C "$repo_root" ls-remote origin "refs/tags/$previous_tag" "refs/tags/$previous_tag^{}" | tail -n 1 | cut -f1)"
  fi
  if [ -z "$ref" ] && [ "$previous_sha" = "$sha" ]; then
    rm -rf "$out"
    echo "$previous_tag already ships $sha, the head of main. Nothing to release."
    return 0
  fi

  step "Preparing $wt at $sha"
  reset_worktree "$wt" "$sha"
  use_pinned_node "$wt/package.json"
  install_build_deps "$wt"

  local version tag name upstream_tag
  (cd "$wt" && node scripts/fork/resolve-fork-version.ts \
    --upstream-tags-file "$work/upstream-tags.txt" \
    --fork-tags-file "$work/fork-tags.txt" \
    --sha "$sha") >"$work/version.txt"
  version="$(sed -n 's/^version=//p' "$work/version.txt")"
  tag="$(sed -n 's/^tag=//p' "$work/version.txt")"
  name="$(sed -n 's/^name=//p' "$work/version.txt")"
  upstream_tag="$(node "$repo_root/scripts/fork/select-upstream-tag.ts" <"$work/upstream-tags.txt")"
  [ -n "$version" ] && [ -n "$tag" ] || die "Could not resolve the release version."
  echo "Releasing $tag ($name) from $sha, which contains upstream $upstream_tag."

  {
    printf 'SHA=%q\n' "$sha"
    printf 'VERSION=%q\n' "$version"
    printf 'TAG=%q\n' "$tag"
    printf 'NAME=%q\n' "$name"
    printf 'UPSTREAM_TAG=%q\n' "$upstream_tag"
    printf 'T3CODE_CLERK_PUBLISHABLE_KEY=%q\n' "$(public_config CLERK_PUBLISHABLE_KEY "$wt")"
    printf 'T3CODE_CLERK_JWT_TEMPLATE=%q\n' "$(public_config CLERK_JWT_TEMPLATE "$wt")"
    printf 'T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=%q\n' "$(public_config CLERK_CLI_OAUTH_CLIENT_ID "$wt")"
    printf 'T3CODE_RELAY_URL=%q\n' "$(public_config RELAY_URL "$wt")"
    printf 'T3CODE_TELEMETRY_CHANNEL=dev\n'
  } >"$out/release.env"

  # The notes follow upstream's layout so the update popover reads them the same way.
  step "Writing release notes"
  if [ -n "$previous_sha" ]; then
    git -C "$repo_root" log --first-parent --format=%s "$previous_sha..$sha" | grep -v '^Merge upstream ' >"$work/fork-commits.txt" || true
    git -C "$repo_root" for-each-ref --merged "$sha" --no-merged "$previous_sha" --format='%(refname:lstrip=2)' refs/upstream-tags >"$work/new-upstream-tags.txt"
  else
    : >"$work/fork-commits.txt"
    echo "$upstream_tag" >"$work/new-upstream-tags.txt"
  fi
  if ! (cd "$wt" && node scripts/fork/write-release-notes.ts \
    --version "$version" \
    --sha "$sha" \
    --upstream-tag "$upstream_tag" \
    --previous-tag "$previous_tag" \
    --fork-commits-file "$work/fork-commits.txt" \
    --upstream-tags-file "$work/new-upstream-tags.txt" \
    --output "$out/release-notes.md"); then
    echo "Writing the notes failed, so the release only names its commit and upstream tag."
    printf 'Built from commit %s.\nContains upstream %s.\n' "$sha" "$upstream_tag" >"$out/release-notes.md"
  fi

  step "Building the linux-arm64 CLI archive"
  (
    cd "$wt"
    load_release_env
    node scripts/update-release-package-versions.ts "$VERSION"
    vp run build:desktop:bundle
    # The Mac packages this same bundle, unbranded, so it never builds JS itself.
    mkdir -p "$out/bundle"
    cp -R apps/server/dist "$out/bundle/server-dist"
    cp -R apps/desktop/dist-electron "$out/bundle/dist-electron"
    node scripts/apply-web-brand-assets.ts nightly apps/server/dist/client
    node apps/server/scripts/cli.ts build-exe --verbose
    cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target aarch64-unknown-linux-gnu
    mkdir -p "$work/resource-monitor/linux-arm64"
    cp native/resource-monitor/target/aarch64-unknown-linux-gnu/release/t3-resource-monitor "$work/resource-monitor/linux-arm64/"
    node scripts/build-cli-archive.ts \
      --platform linux \
      --arch arm64 \
      --version "$VERSION" \
      --resource-monitor-dir "$work/resource-monitor" \
      --output-dir "$out/cli"
    node scripts/smoke-cli-archive.ts --archive "$out/cli/t3-$VERSION-linux-arm64.tar.gz" --expect-version "$VERSION"
  )
}

build_mac() {
  local wt="$repo_root/.worktrees/fork-release-mac"
  local p12="$signing_dir/t3code-fork-signing.p12"
  local cer="$signing_dir/t3code-fork-signing.cer.pem"
  [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || die "The DMG builds on an Apple silicon Mac."
  require_commands git curl shasum tar xcrun security
  load_release_env
  if git -C "$repo_root" ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null; then
    die "$TAG is already released. Run the linux step again for a new version."
  fi

  [ -f "$p12" ] && [ -f "$cer" ] ||
    die "No signing certificate in $signing_dir. Set FORK_SIGNING_DIR to the folder scripts/fork/create-signing-cert.sh wrote."
  if [ -z "${CSC_KEY_PASSWORD:-}" ]; then
    [ -f "$signing_dir/csc_key_password.txt" ] ||
      die "Export CSC_KEY_PASSWORD, or keep it in $signing_dir/csc_key_password.txt."
    CSC_KEY_PASSWORD="$(cat "$signing_dir/csc_key_password.txt")"
  fi
  # electron-builder only lists trusted identities.
  if ! security verify-cert -c "$cer" -p codeSign >/dev/null 2>&1; then
    step "Trusting the fork certificate for code signing (sudo asks for your password)"
    sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$cer"
  fi

  local sdk
  sdk="$(xcrun --sdk macosx --show-sdk-version 2>/dev/null || true)"
  [ "${sdk%%.*}" -ge 26 ] 2>/dev/null ||
    die "The Apple Speech helper needs the macOS 26 SDK, but xcrun found '${sdk:-none}'. Install Apple's Command Line Tools 26 (xcode-select --install) or Xcode 26."

  git -C "$repo_root" cat-file -e "$SHA^{commit}" 2>/dev/null || git -C "$repo_root" fetch --quiet origin
  step "Preparing $wt at $SHA"
  reset_worktree "$wt" "$SHA"
  use_mac_toolchain "$wt/package.json"
  install_build_deps "$wt"
  [ -d "$out/bundle/server-dist" ] || die "No JS bundle in $out/bundle. Run the linux step first."
  cp -R "$out/bundle/server-dist" "$wt/apps/server/dist"
  cp -R "$out/bundle/dist-electron" "$wt/apps/desktop/dist-electron"

  step "Building the macOS arm64 DMG for $VERSION"
  rm -rf "$out/mac"
  (
    cd "$wt"
    export CSC_LINK="$p12" CSC_KEY_PASSWORD CSC_NAME="T3 Code Fork Self-Signed"
    # electron-builder writes nightly-mac.yml only with a GitHub feed, which CI takes from GITHUB_REPOSITORY.
    export T3CODE_DESKTOP_UPDATE_REPOSITORY="$FORK_REPO"
    node scripts/update-release-package-versions.ts "$VERSION"
    vp run dist:desktop:artifact \
      --platform mac \
      --target dmg \
      --arch arm64 \
      --build-version "$VERSION" \
      --self-signed \
      --skip-build \
      --output-dir "$out/mac" \
      --verbose
  )
}

publish() {
  local archive
  require_commands gh
  load_release_env
  archive="t3-$VERSION-linux-arm64.tar.gz"

  step "Checking the release assets"
  [ -d "$out/mac" ] || die "No macOS build in $out/mac. Run the mac step on the Mac first."
  [ -f "$out/cli/$archive" ] || die "$archive is missing from $out/cli. Run the linux step first."
  (
    cd "$out/mac"
    shopt -s nullglob
    dmgs=(*.dmg)
    zips=(*.zip)
    blockmaps=(*.blockmap)
    [ "${#dmgs[@]}" -eq 1 ] || die "Expected one .dmg in $out/mac, found ${#dmgs[@]}."
    [ "${#zips[@]}" -eq 1 ] || die "Expected one .zip in $out/mac, found ${#zips[@]}."
    [ "${#blockmaps[@]}" -ge 1 ] || die "Expected at least one .blockmap in $out/mac."
    grep -qx "version: $VERSION" nightly-mac.yml || die "nightly-mac.yml is missing or does not declare version $VERSION."
  )
  (cd "$out/cli" && sha256 "$archive" >SHA256SUMS)

  # A draft has no git tag, so a draft left by a failed run may be for another commit.
  step "Publishing $TAG"
  case "$(gh release view "$TAG" --repo "$FORK_REPO" --json isDraft --jq .isDraft 2>/dev/null || true)" in
    true) gh release delete "$TAG" --repo "$FORK_REPO" --yes ;;
    false) die "$TAG is already published. Run the linux step again for a new version." ;;
  esac
  # Clients act on a release as soon as it is public, so it stays a draft until every asset is on it.
  gh release create "$TAG" --repo "$FORK_REPO" --draft --prerelease --latest=false \
    --target "$SHA" --title "$NAME" --notes-file "$out/release-notes.md"
  gh release upload "$TAG" --repo "$FORK_REPO" --clobber \
    "$out"/mac/*.dmg "$out"/mac/*.zip "$out"/mac/*.blockmap "$out/mac/nightly-mac.yml" \
    "$out/cli/$archive" "$out/cli/SHA256SUMS"
  gh release edit "$TAG" --repo "$FORK_REPO" --draft=false

  step "Pointing the update feed at $TAG"
  gh api "repos/$FORK_REPO/releases/tags/$TAG" --jq '{tag_name, name, body}' >"$out/nightly.json"
  gh release view update-feed --repo "$FORK_REPO" >/dev/null 2>&1 ||
    gh release create update-feed --repo "$FORK_REPO" --prerelease --latest=false --title "Update feed" \
      --notes "The desktop updater reads this release to find the newest fork build. Do not delete it. See docs/operations/fork-releases.md."
  gh release upload update-feed "$out/nightly.json" --repo "$FORK_REPO" --clobber
  gh release edit update-feed --repo "$FORK_REPO" --draft=false --prerelease --latest=false

  echo
  echo "Published https://github.com/$FORK_REPO/releases/tag/$TAG"
}

release_all() {
  [ "$(uname -s)" = "Darwin" ] ||
    die "The full release runs on the Mac. In the container, run the linux and publish steps on their own."
  require_commands dev
  cd "$repo_root"
  dev exec -- "$repo_root/scripts/fork/release.sh" linux ${1+"$@"}
  [ -f "$out/release.env" ] || return 0
  build_mac
  dev exec -- "$repo_root/scripts/fork/release.sh" publish
}

case "${1:-}" in
  linux)
    shift
    build_linux ${1+"$@"}
    ;;
  mac) build_mac ;;
  publish) publish ;;
  -h | --help) usage ;;
  *) release_all ${1+"$@"} ;;
esac
