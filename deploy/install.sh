#!/usr/bin/env bash
# Install the 「冯杨的吗喽」 LaunchAgent (cn.mimiron.lark-mention) for the current macOS user.
set -euo pipefail

LABEL="cn.mimiron.lark-mention"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${HOME:?HOME is required}"
UID_NUM="$(id -u)"
STATE_DIR="${HOME_DIR}/.local/state/lark-mention"
CONFIG_DIR="${HOME_DIR}/.config/lark-mention"
CONFIG_FILE="${LARK_MENTION_CONFIG:-${CONFIG_DIR}/config.json}"
PLIST_DEST="${HOME_DIR}/Library/LaunchAgents/${LABEL}.plist"
TEMPLATE="${ROOT}/deploy/${LABEL}.plist.template"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "install.sh only supports macOS (launchd)." >&2
  exit 1
fi

export NVM_DIR="${NVM_DIR:-${HOME_DIR}/.nvm}"
if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  # nvm is a shell function; sourcing it is the supported way to select Node 24.
  . "${NVM_DIR}/nvm.sh"
  nvm use 24
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "node not found. Install Node 24 with nvm, then re-run." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ "${NODE_MAJOR}" -lt 24 ]]; then
  echo "Node ${NODE_MAJOR} is too old; this daemon needs Node 24." >&2
  exit 1
fi

cd "${ROOT}"
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi
npm run build

mkdir -p "${STATE_DIR}/logs" "${CONFIG_DIR}" "${HOME_DIR}/Library/LaunchAgents"
if [[ ! -f "${CONFIG_FILE}" ]]; then
  cp "${ROOT}/config.example.json" "${CONFIG_FILE}"
  chmod 600 "${CONFIG_FILE}"
  echo "Wrote ${CONFIG_FILE}. Fill in Feishu credentials and the infra-mon path, then re-run install.sh." >&2
  exit 78
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
PATH_VALUE="${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

python3 - "${TEMPLATE}" "${PLIST_DEST}" "${NODE_BIN}" "${ROOT}/dist/index.js" "${HOME_DIR}" "${ROOT}" "${PATH_VALUE}" "${CONFIG_FILE}" "${STATE_DIR}" <<'PY'
import pathlib, sys
template, dest, node, entry, home, repo, path_value, config, state = sys.argv[1:]
text = pathlib.Path(template).read_text()
replacements = {
    "__NODE__": node,
    "__ENTRY__": entry,
    "__HOME__": home,
    "__REPO__": repo,
    "__PATH__": path_value,
    "__CONFIG__": config,
    "__STATE__": state,
}
for key, value in replacements.items():
    if key not in text:
        raise SystemExit(f"template is missing {key}")
    text = text.replace(key, value)
pathlib.Path(dest).write_text(text)
PY

launchctl bootout "gui/${UID_NUM}" "${PLIST_DEST}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_DEST}"
launchctl enable "gui/${UID_NUM}/${LABEL}" || true
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"
echo "Loaded ${LABEL}."
echo "Logs: ${STATE_DIR}/logs/"
echo "If launchd stops restarting the job, check for exit code 78 (bad config or path)."
