#!/usr/bin/env bash
# publish.yml: verify a downloaded prebuilt artifact holds only the expected
# executable file (no symlinks or extra files) and matches the SHA-256 digest
# exported by packages.yml.
#
#   check-prebuilt.sh <dir> <asset name> <sha256 hex>
set -euo pipefail

DIR="${1:?artifact directory}"
ASSET="${2:?prebuilt asset name}"
WANT256="${3:?sha256}"

case "$ASSET" in
  aiand-darwin-arm64|aiand-darwin-x64|aiand-linux-x64|aiand-linux-arm64|aiand-win32-x64.exe|aiand-win32-arm64.exe) ;;
  *)
    echo "::error::unexpected prebuilt asset name: $(printf '%q' "$ASSET")"
    exit 1
    ;;
esac
if ! [[ "$WANT256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "::error::expected a 64-character lowercase hex sha256 for $ASSET; got $(printf '%q' "$WANT256")"
  exit 1
fi
if [ ! -d "$DIR" ]; then
  echo "::error::the prebuilt artifact directory for $ASSET is missing. Nothing was published"
  exit 1
fi

FOUND=()
while IFS= read -r -d '' path; do
  FOUND+=("${path#"$DIR"/}")
done < <(find "$DIR" -mindepth 1 -print0)
if [ "${#FOUND[@]}" -ne 1 ] || [ "${FOUND[0]}" != "$ASSET" ] || [ ! -f "$DIR/$ASSET" ] || [ -L "$DIR/$ASSET" ]; then
  echo "::error::the prebuilt artifact must hold only $ASSET; it holds:$(printf ' %q' ${FOUND[@]+"${FOUND[@]}"})"
  exit 1
fi

GOT256="$(openssl dgst -sha256 -r "$DIR/$ASSET" | cut -d' ' -f1)"
if [ "$GOT256" != "$WANT256" ]; then
  echo "::error::$ASSET is not the file the packages job built (sha256 $GOT256, expected $WANT256). Nothing was published"
  exit 1
fi
echo "$ASSET matches the packages job's sha256 $GOT256"
