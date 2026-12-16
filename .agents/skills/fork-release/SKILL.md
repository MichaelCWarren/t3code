---
name: fork-release
description: Build and publish a T3 Code fork release (self-signed macOS DMG plus linux-arm64 CLI archive) with scripts/fork/release.sh, including rollbacks to an earlier commit. Use when the user asks to release, ship, publish, or roll back the fork, or runs /fork-release.
---

# Release the fork

`scripts/fork/release.sh` builds the release in three steps and hands files between them in
`release/fork/`:

1. `linux`, in the dev container: picks the version, writes the notes, builds the JS bundle and the
   linux-arm64 CLI archive.
2. `mac`, on the Mac: packages and signs the bundle as the DMG. From the dev container it runs through
   the `release-mac` host command; when the project or the thread runs on Host it runs directly.
3. `publish`, in the dev container: creates the GitHub release and points the update feed at it.

The release ships `origin/main` unless the user names a commit. A named commit must be in `main`.
It ships with a newer version, which is how a rollback works. Never delete a published release.

## Where you are running decides the steps

Check `uname -s`.

### In the dev container (`Linux`)

One `/fork-release` turn finishes the release from here.

1. If `release/fork/release.env` and `release/fork/cli/*.tar.gz` both exist and the user named no
   commit, the Linux half is done; go to step 2. Otherwise run
   `USHER_MAX_WAIT=0 scripts/fork/release.sh linux [commit]` from the repository root. If it prints
   "Nothing to release", the newest release already ships `main`. Report that and stop.
2. If `release/fork/mac` already holds a `.dmg`, go to step 3. Otherwise call `t3_host_command` with
   name `release-mac`. It runs on the Mac right away, and the call blocks until the DMG is built (up
   to the entry's timeout).
3. Run `USHER_MAX_WAIT=0 scripts/fork/release.sh publish`.

Host commands exist only in a thread that runs in the runtime. On the Mac (a host project or a host
thread), `uname -s` is `Darwin` and the Mac path below applies.

If step 2 does not finish with a built DMG:

- **Not configured** (the tool says `release-mac` is not a host command of this runtime, or the
  project is not running in a runtime): tell the user to add this in Settings → Runtimes → their dev
  runtime → Host commands:
  - name `release-mac`
  - label `Package and sign the fork DMG`
  - command `scripts/fork/release.sh mac`
  - timeout 2700 seconds

  Then say the Linux half is built and `/fork-release` will pick up from the Mac step. Stop.

- **Failed** (non-zero exit): read `outputTail`. If Command Line Tools 26 or the certificate is
  missing, report what it printed and stop; never create a new certificate. If it says the version
  is "already released", run the `linux` step again. If it failed on the trust step, a host command
  cannot type a password: give the user the one-time `sudo security add-trusted-cert ...` command
  from the Mac section below to run in a terminal on the Mac, then run `/fork-release` again.
- **Timed out** (`timedOut: true`): report the timeout and the tail. If the build was still
  progressing, suggest raising the entry's timeout (max 3600 seconds).
- **Cancelled**: the user stopped the turn. Do not retry. Say the Linux half is built and
  `/fork-release` resumes from the Mac step.

### On the Mac (`Darwin`)

The project or the thread runs on Host. The container must be up (`dev status`; if it is stopped, ask the user
before running `dev up`).

- If `release/fork/release.env` and `release/fork/cli/*.tar.gz` both exist, the Linux half is done.
  Run `scripts/fork/release.sh mac`, then `dev exec -- "$PWD/scripts/fork/release.sh" publish`.
- Otherwise run `scripts/fork/release.sh [commit]`, which does all three steps.

The Mac step needs Apple's Command Line Tools 26 and the signing certificate in
`~/t3code-fork-signing` (or `FORK_SIGNING_DIR`). If the script says either is missing, tell the user
what it printed and stop. Never create a new certificate: installed fork builds only accept updates
signed by the existing one.

The first Mac build trusts that certificate for code signing with `sudo`, which needs the user's
password. If the script stops there, ask the user to run this once in a terminal and then run
`/fork-release` again:

```sh
sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain ~/t3code-fork-signing/t3code-fork-signing.cer.pem
```

## When a step fails

Each step can run again on its own, from what the step before left in `release/fork/`. Fix the
cause and rerun the failed step rather than starting over. A failed `publish` leaves a draft, which
the next `publish` deletes and replaces. `publish` refuses to touch a release that is already
public. If it says so, the version is taken, so run the `linux` step again for a new one.

## Report

Give the release tag and its URL (`https://github.com/MichaelCWarren/t3code/releases/tag/<tag>`),
the commit and upstream tag it contains, and whether the update feed moved. If you ran on the Mac because the project's
**Run in** is Host, remind the user to switch it back to the dev container. Don't remind them when
you ran from a host thread.
