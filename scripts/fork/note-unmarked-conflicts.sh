#!/usr/bin/env bash
# Reads conflicted paths of a merge of upstream into the fork, one per line. Git leaves no markers
# when one side deleted or moved a file, so the merge would commit either side's file silently.
# This writes one marker line at the top of each such text file, which fails the markers check
# and tells the resolver what happened there.
set -euo pipefail

while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] && [ -s "$path" ] || continue
  grep -qI '' -- "$path" || continue
  grep -qE '^(<<<<<<<|>>>>>>>)( |$)' -- "$path" && continue
  case "$(git status --porcelain=v1 -- "$path" | cut -c1-2)" in
    UD) what="upstream deleted or moved this file, and the fork had changed it" ;;
    DU) what="the fork deleted this file, and upstream changed it" ;;
    AU) what="the fork added this file where upstream moved or renamed files" ;;
    UA) what="upstream added this file where the fork moved or renamed files" ;;
    *) what="git could not mark this conflict" ;;
  esac
  note="$(mktemp)"
  { echo "<<<<<<< fork-sync: $what"; cat -- "$path"; } > "$note"
  # Writing over the file keeps its mode, so a script stays executable.
  cat -- "$note" > "$path"
  rm -f -- "$note"
done
