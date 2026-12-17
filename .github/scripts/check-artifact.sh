#!/usr/bin/env bash
# publish.yml and packages.yml: a job uses only the file an earlier job built.
# The earlier job hands over the file's name and digests as job outputs, and
# the file itself as an artifact; this stops unless the artifact directory
# holds exactly that one regular file with those digests.
#
#   check-artifact.sh <dir> <aiand-cli-<version>.tgz> <sha256 hex> <sha512 base64>
#     The npm tarball the build job packed: both digests must match.
#   check-artifact.sh <dir> <prebuilt name> <sha256 hex>
#     A standalone prebuilt the packages job built (scripts/release.mjs
#     PREBUILT_PLATFORMS names them): the sha256 must match.
#   check-artifact.sh --print-sha256 <dir> <prebuilt name>
#     The same one-file check, then print the file's sha256 (packages.yml
#     exports it for publish.yml).
set -euo pipefail

PRINT=0
if [ "${1:-}" = "--print-sha256" ]; then
  PRINT=1
  shift
fi
# A failure is a GitHub error annotation. With --print-sha256, stdout carries
# only the digest a caller captures, so the annotation goes to stderr.
fail() {
  if [ "$PRINT" = 1 ]; then
    echo "::error::$*" >&2
  else
    echo "::error::$*"
  fi
  exit 1
}
DIR="${1:?artifact directory}"
NAME="${2:?file name}"

if [[ "$NAME" == */* ]]; then
  fail "the earlier job named a path, not a file name: $(printf '%q' "$NAME")"
fi
case "$NAME" in
  aiand-cli-*.tgz)
    KIND=tarball
    BUILT_BY="the build job packed"
    ;;
  *)
    # A prebuilt is aiand-<os>-<arch>, with .exe on Windows only.
    if ! [[ "$NAME" =~ ^aiand-(darwin|linux)-[a-z0-9]+$ || "$NAME" =~ ^aiand-win32-[a-z0-9]+\.exe$ ]]; then
      fail "$(printf '%q' "$NAME") is neither an aiand-cli-<version>.tgz nor a prebuilt aiand-<os>-<arch> name"
    fi
    KIND=prebuilt
    BUILT_BY="the packages job built"
    ;;
esac
if [ "$PRINT" = 1 ]; then
  if [ "$KIND" != prebuilt ] || [ "$#" -ne 2 ]; then
    fail "usage: check-artifact.sh --print-sha256 <dir> <prebuilt name>"
  fi
else
  WANT256="${3-}"
  if ! [[ "$WANT256" =~ ^[0-9a-f]{64}$ ]]; then
    fail "expected a 64-character lowercase hex sha256 for $NAME; got $(printf '%q' "$WANT256")"
  fi
  if [ "$KIND" = tarball ]; then
    WANT512="${4:?sha512}"
  elif [ "$#" -ne 3 ]; then
    fail "a prebuilt takes only a sha256"
  fi
fi
if [ ! -d "$DIR" ]; then
  fail "the artifact directory for $NAME is missing. Nothing was published"
fi

FOUND=()
while IFS= read -r -d '' path; do
  FOUND+=("${path#"$DIR"/}")
done < <(find "$DIR" -mindepth 1 -print0)
if [ "${#FOUND[@]}" -ne 1 ] || [ "${FOUND[0]}" != "$NAME" ] || [ ! -f "$DIR/$NAME" ] || [ -L "$DIR/$NAME" ]; then
  fail "the artifact must hold only $NAME; it holds:$(printf ' %q' ${FOUND[@]+"${FOUND[@]}"})"
fi

GOT256="$(openssl dgst -sha256 -r "$DIR/$NAME" | cut -d' ' -f1)"
if [ "$PRINT" = 1 ]; then
  printf '%s\n' "$GOT256"
  exit 0
fi
MISMATCH=0
[ "$GOT256" = "$WANT256" ] || MISMATCH=1
if [ "$KIND" = tarball ]; then
  GOT512="$(openssl dgst -sha512 -binary "$DIR/$NAME" | openssl base64 -A)"
  [ "$GOT512" = "$WANT512" ] || MISMATCH=1
fi
if [ "$MISMATCH" = 1 ]; then
  fail "$NAME is not the file $BUILT_BY (sha256 $GOT256, expected $WANT256). Nothing was published"
fi
echo "$NAME matches the sha256 $GOT256 of the file $BUILT_BY"
