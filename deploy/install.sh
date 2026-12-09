#!/usr/bin/env bash
# Install the 「冯杨的吗喽」 LaunchAgent (cn.mimiron.lark-mention) for the current macOS user.
# The job runs the single-file executable, not a separate Node install.
set -euo pipefail

LABEL="cn.mimiron.lark-mention"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${HOME:?HOME is required}"
UID_NUM="$(id -u)"
STATE_DIR="${HOME_DIR}/.local/state/lark-mention"
CONFIG_DIR="${HOME_DIR}/.config/lark-mention"
CONFIG_FILE="${LARK_MENTION_CONFIG:-${CONFIG_DIR}/config.json}"
ENV_FILE="${LARK_MENTION_ENV_FILE:-${CONFIG_DIR}/env}"
PLIST_DEST="${HOME_DIR}/Library/LaunchAgents/${LABEL}.plist"
TEMPLATE="${ROOT}/deploy/${LABEL}.plist.template"
INSTALL_BIN="${HOME_DIR}/.local/bin/lark-mention"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "install.sh only supports macOS (launchd)." >&2
  exit 1
fi

case "$(uname -m)" in
  arm64) ARCH_NAME="arm64" ;;
  x86_64) ARCH_NAME="x64" ;;
  *)
    echo "unsupported architecture: $(uname -m). The published binary is darwin-arm64." >&2
    exit 1
    ;;
esac

SRC_BIN="${ROOT}/dist/lark-mention-darwin-${ARCH_NAME}"

export NVM_DIR="${NVM_DIR:-${HOME_DIR}/.nvm}"
if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR}/nvm.sh"
  nvm use 24 >/dev/null 2>&1 || true
fi

node_ok=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
  if [[ "${NODE_MAJOR}" -ge 24 ]]; then
    node_ok=1
  fi
fi

sources_newer=0
if [[ ! -x "${SRC_BIN}" ]]; then
  sources_newer=1
else
  while IFS= read -r -d '' _; do
    sources_newer=1
    break
  done < <(find "${ROOT}/src" "${ROOT}/scripts" "${ROOT}/package.json" "${ROOT}/package-lock.json" "${ROOT}/tsconfig.json" "${ROOT}/tsconfig.typecheck.json" -type f -newer "${SRC_BIN}" -print0 2>/dev/null || true)
fi

if [[ "${node_ok}" -eq 1 && "${sources_newer}" -eq 1 ]]; then
  echo "Rebuilding ${SRC_BIN}; sources are newer than the installed binary."
  cd "${ROOT}"
  if [[ -f package-lock.json ]]; then
    npm ci
  else
    npm install
  fi
  npm run package
elif [[ "${sources_newer}" -eq 1 && -x "${SRC_BIN}" ]]; then
  echo "Sources are newer than ${SRC_BIN}, but Node 24 is not available. Installing the existing binary." >&2
elif [[ ! -x "${SRC_BIN}" ]]; then
  if command -v node >/dev/null 2>&1; then
    echo "Node ${NODE_MAJOR:-unknown} is too old to build the executable. Use Node 24." >&2
  else
    echo "No ${SRC_BIN} and node is not installed." >&2
    echo "Download the darwin-arm64 artifact into dist/, or install Node 24 and re-run." >&2
  fi
  exit 1
fi

if [[ ! -x "${SRC_BIN}" ]]; then
  echo "expected executable at ${SRC_BIN}" >&2
  exit 1
fi

mkdir -p "${STATE_DIR}/logs" "${CONFIG_DIR}" "${HOME_DIR}/Library/LaunchAgents" "$(dirname "${INSTALL_BIN}")"
if [[ ! -f "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<'EOF'
# Read by the LaunchAgent via LARK_MENTION_ENV_FILE. Mode 600.
# Do not put these values in the plist.
FEISHU_APP_ID=
FEISHU_APP_SECRET=
FEISHU_CHAT_ID=
GROK_WEBHOOK_URL=
GROK_WEBHOOK_TOKEN=
# Optional. If GROK_WEBHOOK_TOKEN is empty on macOS, the process reads this Keychain item:
# security add-generic-password -s malou-grok-webhook -a "$USER" -w 'the-token'
GROK_WEBHOOK_KEYCHAIN_SERVICE=
# Optional. Comma-separated open_ids. Empty allows every operator.
MALOU_CARD_OPERATOR_ALLOWLIST=
EOF
  chmod 600 "${ENV_FILE}"
  echo "Wrote ${ENV_FILE}. Fill in the Feishu app and the Grok webhook, then re-run install.sh." >&2
  echo "The webhook token stays in this file or in the Keychain. It is not written into the plist." >&2
  exit 78
fi
if [[ ! -f "${CONFIG_FILE}" ]]; then
  cp "${ROOT}/config.example.json" "${CONFIG_FILE}"
  chmod 600 "${CONFIG_FILE}"
  echo "Wrote ${CONFIG_FILE}." >&2
fi

cp "${SRC_BIN}" "${INSTALL_BIN}"
chmod +x "${INSTALL_BIN}"

PATH_VALUE="/opt/homebrew/bin:/usr/local/bin:${HOME_DIR}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if command -v codex >/dev/null 2>&1; then
  PATH_VALUE="$(dirname "$(command -v codex)"):${PATH_VALUE}"
fi

python3 - "${TEMPLATE}" "${PLIST_DEST}" "${INSTALL_BIN}" "${HOME_DIR}" "${PATH_VALUE}" "${CONFIG_FILE}" "${STATE_DIR}" "${ENV_FILE}" <<'PY'
import pathlib, sys
template, dest, binary, home, path_value, config, state, env_file = sys.argv[1:]
text = pathlib.Path(template).read_text()
replacements = {
    "__BIN__": binary,
    "__HOME__": home,
    "__PATH__": path_value,
    "__CONFIG__": config,
    "__STATE__": state,
    "__ENV_FILE__": env_file,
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
echo "Binary: ${INSTALL_BIN}"
echo "Logs: ${STATE_DIR}/logs/"
echo "If launchd stops restarting the job, check for exit code 78 (bad config or path)."
