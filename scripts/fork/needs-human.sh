#!/usr/bin/env bash
# Reads conflicted paths, one per line, and prints those the resolver must not get: any conflict
# under .github/ or scripts/fork/, which the resolver may not edit because jobs holding the fork's
# secrets run them, and binary files, which have no text to merge.
set -euo pipefail

while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  case "$path" in
    .github/* | scripts/fork/*) echo "$path" ;;
    *) if [ -s "$path" ] && ! grep -qI '' -- "$path"; then echo "$path"; fi ;;
  esac
done
