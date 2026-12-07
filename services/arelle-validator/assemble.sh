#!/bin/bash
# Put everything the host needs in one folder: the service and the taxonomy
# packages it validates against. The packages have one home in the repository,
# docs/reference/bokslut/taxonomi/, and are copied from there on every run, so
# the service can never validate against another copy than `npm run
# validate:ixbrl` does.
#
#   bash assemble.sh [folder]  default: ./dist
#
# What the folder held is replaced, apart from its link to the host's project
# (.vercel), so a folder is linked once. To be safe with a mistyped path, a
# folder this script did not make is never touched.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
OUT="${1:-$HERE/dist}"
MARK=".assembled-arelle-validator"
TAXONOMY="$REPO/docs/reference/bokslut/taxonomi"

if [ -e "$OUT" ] && [ ! -f "$OUT/$MARK" ]; then
  echo "assemble: $OUT exists and was not made by this script; choose another folder." >&2
  exit 1
fi
mkdir -p "$OUT"
find "$OUT" -mindepth 1 -maxdepth 1 ! -name .vercel -exec rm -rf {} +
mkdir -p "$OUT/taxonomy"
touch "$OUT/$MARK"

# public/ is all the host serves as files: without it the bundle itself (the
# source and the packages) would be downloadable.
cp -R "$HERE/api" "$HERE/arelle_validator" "$HERE/public" "$OUT/"
cp "$HERE/requirements.txt" "$HERE/vercel.json" "$HERE/.python-version" "$OUT/"
cp "$TAXONOMY"/taxonomi-paket-*.zip "$OUT/taxonomy/"
find "$OUT" -name __pycache__ -type d -prune -exec rm -rf {} +

# What is copied is the working tree, not a commit: say so when they differ.
if [ -n "$(git -C "$REPO" status --porcelain -- services/arelle-validator docs/reference/bokslut/taxonomi 2>/dev/null)" ]; then
  echo "assemble: note: the service or the packages have changes that are not committed." >&2
fi

echo "assemble: $OUT"
( cd "$OUT" && find . -type f ! -name "$MARK" ! -path './.vercel/*' | sort | sed 's#^\./#  #' )
