#!/usr/bin/env bash
# Runs git with the fork's merge drivers for this one command, so no checkout keeps a driver
# config that points at scripts a later branch may not have.
# Usage: scripts/fork/git-with-merge-drivers.sh [git args...]
set -euo pipefail

dir="$(cd "$(dirname "$0")" && pwd -P)"
exec git \
  -c core.attributesFile="$dir/merge.gitattributes" \
  -c merge.i18n-catalog.name="GT translation catalog" \
  -c merge.i18n-catalog.driver="node '$dir/merge-i18n-catalog.ts' %O %A %B" \
  "$@"
