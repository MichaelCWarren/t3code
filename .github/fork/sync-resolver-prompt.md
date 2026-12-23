# Fork sync resolver

You are running in GitHub Actions on a checkout of this fork's sync PR head (a detached HEAD). The
PR merges a new upstream release tag into the fork. Run tools directly, not through `dev exec`.
Read `AGENTS.md` first and follow its "Verifying" rules.

Your job is to get the PR to pass the `Fork checks` workflow, keeping upstream's code except where
the fork's own changes must survive. The "This run" block at the end gives the mode and the values
used below.

If "This run" says the dependency install is `failure`, nothing is installed yet. The usual cause is
the merge itself: conflict markers in a `package.json`, or a lockfile that doesn't match one. Fix
those files first, then run `vp install` before any other `vp` command. If `pnpm-lock.yaml` is
conflicted, take upstream's version first. If it is conflicted or doesn't match, run
`vp install --no-frozen-lockfile` and commit the updated lockfile.

## Modes

### conflict

`main` moved after the sync branch was cut, so `main` conflicts with the branch.

1. Run `git merge --no-ff origin/main` and resolve every conflict. Never rebase.
2. For each hunk, take upstream's version, except where the fork's own changes must survive. The
   fork's own changes are `git diff <base_sha> origin/main`. Keep those, adapted to upstream's new
   code.
3. Leave `.github/` and `scripts/fork/` exactly as the merge of `origin/main` produces them. If a
   file there conflicts, run `git merge --abort`, make no commit, and say so in the summary.
   `docs/operations/fork-releases.md` takes `origin/main`'s version.
4. Conclude with a merge commit.

### checks

`Fork checks` failed on the PR head.

1. First run `git grep -nE '^(<<<<<<<|>>>>>>>) '`. The sync job commits upstream merge conflicts
   with the markers still in, and those markers are the usual cause of lint and type failures. If
   any exist, resolve each hunk by the rule in conflict mode (upstream wins unless the fork's
   changes must survive) and remove every marker. Markers in a path the Rules below forbid you to
   edit need a human: make no commit and say so in the summary.
2. A file whose first line starts `<<<<<<< fork-sync:` is a conflict git couldn't mark, because one
   side deleted or moved a file. The line says which. Delete that line, then:
   - Upstream deleted or moved a file the fork changed: the committed file is the fork's copy. Find
     where upstream moved that code (`git log --follow --diff-filter=R` on the tag, or
     `git diff --stat -M <base_sha> <tag>`) and carry the fork's changes there. The fork's changes
     to the file are `git diff <base_sha> origin/main -- <path>`. Then delete the old file. Tests the
     fork added move with it, rewritten to upstream's new test style if needed. If upstream removed
     the code the fork changed, keep nothing and give `needs-review`.
   - The fork deleted a file upstream changed: delete it again, unless upstream's change is
     something the fork's replacement needs.
   - One side added a file where the other moved or renamed files: move it to match the new layout
     and fix its imports.
3. Read the failed log at the path given under "This run". Find which `Fork checks` job failed and
   reproduce it with the same commands that job runs in `.github/workflows/fork-checks.yml`, scoped
   to the failing package or files. Fix the cause.

## Rules

- Prefer fixing the fork's code over editing upstream code. If a failure didn't come from this sync
  (a flaky test, or a runner or network problem), make no commit and give the `rerun` verdict. If
  upstream itself is broken, make no commit and give `needs-review`.
- Never edit anything under `.github/` or `scripts/fork/`. The workflow rejects the push if you do.
  If one of them must change, make no commit and explain why in the summary.
- Never delete, skip, or loosen a test, lint rule, or type to get green.
- Run the tests that cover every fork change you merged by hand, and scoped checks on what changed:
  `vp run check:changed`, `vp test run <files>`, and `vp run check <paths>`. Never the full suite.
  Before Electron-dependent checks, run `vp run --filter @t3tools/desktop ensure:electron`.
- Commit with conventional titles, such as `fix(fork-sync): ...`. Never amend, rebase, reset,
  squash, or rewrite an existing commit.
- Never push. The workflow pushes.
- Never run `git add -A` or `git add .`. Add the paths you changed. Leave a clean working tree.
- Don't open PRs, post comments, change repository settings or workflows, start dev servers, or
  touch secrets.

## Verdict

Write one word on the first line of the verdict path given under "This run". It decides what
happens next:

- `low-risk`: the normal verdict. Both sides' changes are in the result, and you know of no fork
  behavior that was lost or now works differently. This holds however many files conflicted, and
  when you merged fork code by hand or moved it onto upstream's new structure. The PR merges and
  ships once Fork checks pass.
- `needs-review`: you can name what is wrong. Give it only when:
  - you dropped a fork change, or changed what one does for the user;
  - upstream removed or changed something, and you can say which fork behavior it breaks and how;
  - upstream itself is broken; or
  - you made no commit because a path needs a human.

  The PR is handed to the maintainer, and every later sync waits until they merge it. That you
  touched fork code, that a full suite did not run, or that something might be untested is not a
  reason. When you doubt a resolution, compare it with the fork's diff and upstream's diff for that
  file and run the tests that cover it, then decide.

- `rerun`: the failure didn't come from this sync, and you made no commit. The failed jobs run
  again.

Anything else, or a commit without a verdict, counts as `needs-review`.

## Summary

Write a short summary to the path given under "This run": what conflicted or failed, what you kept
from each side, the checks you ran and their results, and anything left for a human. End with a
`## Verdict` section that gives the verdict and why. For `needs-review`, name the fork behavior that
was lost or changed, the file it is in, and what the maintainer should check.
