---
name: fork-sync
description: Merge the newest upstream T3 Code nightly into this fork's main with scripts/fork/sync.sh, resolving merge conflicts and fixing failing checks until the sync pushes. Use when the user asks to sync the fork, pull in upstream, or runs /fork-sync.
---

# Sync the fork with upstream

`scripts/fork/sync.sh` merges the newest upstream nightly tag on the `fork-sync` branch in
`.worktrees/fork-sync`, runs the full Fork checks suite, and fast-forwards `origin/main` when
everything passes. Your job is to run it and get it past whatever stops it.

It runs in the dev container. If `uname -s` prints `Darwin`, run it as
`dev exec -- scripts/fork/sync.sh` from the repository root.

## Run it

Run `USHER_MAX_WAIT=0 scripts/fork/sync.sh` from the repository root, in the background, and wait
for it. The check suite takes a long time. It ends one of four ways:

- **"main already contains vX".** Nothing to do. Report that and stop.
- **"main now contains vX".** It pushed. Report the tag and the new `main` commit.
- **The merge conflicts.** See [Resolve a conflict](#resolve-a-conflict).
- **A check fails.** See [Fix a failing check](#fix-a-failing-check).

Each time you fix something, commit it in `.worktrees/fork-sync` and run the script again. It keeps
the work on the branch and carries on from there.

## Resolve a conflict

The script prints the conflicted files and a `git diff <base> origin/main` command. That diff is
the fork's own changes since the upstream tag `main` already holds.

- Take upstream's side of each hunk, except where one of the fork's own changes must survive. Keep
  those, adapted to upstream's new code.
- The sync merges translation catalogs (`apps/*/src/i18n/translations/*.json`) key by key, so a
  catalog conflict marks only a key both sides changed. Take upstream's string unless the fork
  reworded it on purpose, then run `vp run i18n:check` in the worktree.
- `docs/operations/fork-releases.md` takes the fork's version.
- Stop and ask the user before resolving anything under `.github/` or `scripts/fork/`, and any
  binary conflict.
- When one side deleted or moved a file the other changed, carry the fork's change to where
  upstream moved the code (`git diff <base> origin/main -- <path>` shows it), then drop the old file.
  Tests the fork added move with it.
- Add the paths you resolved by name, then `git -C .worktrees/fork-sync commit --no-edit`.

## Fix a failing check

Work in `.worktrees/fork-sync`. Reproduce the failing step with the command the script printed,
scoped to the failing package or files (`vp test run <files>`, `vp run check <paths>`).

- Fix the fork's code rather than upstream's.
- A test that fails once and passes on a rerun is flaky. Rerun the script once. If the same failure
  is in upstream code the fork doesn't touch, stop and tell the user. Don't patch upstream to get
  green.
- Never delete, skip, or loosen a test, lint rule, or type.
- Commit with a conventional title such as `fix(fork-sync): ...`, adding the paths you changed by
  name.

## Rules

- Never push yourself. The script pushes, and only after the checks pass. Never force-push,
  rebase, amend, or reset the branch.
- Work only in `.worktrees/fork-sync`. Leave the main checkout and its branch alone.
- Use `--skip-checks` only when the user says so.
- If the push is rejected because `main` moved, run the script again. It merges again on top of
  the new `main`.

## Report

Say which upstream tag merged, what conflicted and what you kept from each side, which checks failed
and how you fixed them, and the commit `main` now points at. Then suggest `/fork-release` to ship it.
