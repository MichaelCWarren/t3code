#!/usr/bin/env bash
# Stop hook for the sync resolver. The job throws away a run that ends with uncommitted changes or
# no verdict, so exit 2 sends Claude back to finish.
set -uo pipefail
cd "${CLAUDE_PROJECT_DIR:?}" || exit 1

missing=()
if [ -n "$(git status --porcelain)" ] || [ -e "$(git rev-parse --git-path MERGE_HEAD)" ]; then
  missing+=("There are uncommitted changes. Finish the work, commit the files it needs, and restore or delete the rest.")
fi
for file in summary.md verdict.txt; do
  [ -s ".t3/fork-sync/$file" ] || missing+=(".t3/fork-sync/$file is not written.")
done
[ "${#missing[@]}" -eq 0 ] && exit 0

{
  echo "You are not done, and nobody will reply to a message. If a command still runs in the background, wait for it."
  printf -- '- %s\n' "${missing[@]}"
} >&2
exit 2
