#!/usr/bin/env bash
# Remove the cn.mimiron.lark-mention LaunchAgent. State under ~/.local/state/lark-mention is kept.
set -euo pipefail

LABEL="cn.mimiron.lark-mention"
PLIST="${HOME:?HOME is required}/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "uninstall.sh only supports macOS (launchd)." >&2
  exit 1
fi

launchctl bootout "gui/${UID_NUM}" "${PLIST}" >/dev/null 2>&1 || \
  launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
rm -f "${PLIST}"
echo "Uninstalled ${LABEL}."
