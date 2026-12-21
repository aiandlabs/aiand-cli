#!/bin/sh
# Removes the ai& CLI that the macOS package installed. Run as root:
#
#   sudo /usr/local/aiand/uninstall.sh
#
# Users' sign-in and settings under their home folders are not touched; run
# `aiand logout --all` as each user first to remove those.
set -eu
if [ "$(/usr/bin/id -u)" -ne 0 ]; then
  echo "Run as root: sudo $0" >&2
  exit 1
fi
link="/usr/local/bin/aiand"
if [ -L "$link" ] && [ "$(/usr/bin/readlink "$link")" = "/usr/local/aiand/bin/aiand" ]; then
  /bin/rm -f "$link"
fi
/bin/rm -f /private/etc/paths.d/aiand
/bin/rm -rf /usr/local/aiand
/usr/sbin/pkgutil --forget com.aiand.cli > /dev/null 2>&1 || true
echo "ai& CLI removed."
