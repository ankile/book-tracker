#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# The settings every image is rendered with (hashed by rendered.ts).
source "${SCRIPT_DIR}/render-settings.sh"

if [[ -n "${PUPPETEER_EXECUTABLE_PATH:-}" ]]; then
  CHROME_BIN="${PUPPETEER_EXECUTABLE_PATH}"
elif [[ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]]; then
  CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
elif command -v google-chrome >/dev/null 2>&1; then
  CHROME_BIN="$(command -v google-chrome)"
elif command -v chromium >/dev/null 2>&1; then
  CHROME_BIN="$(command -v chromium)"
else
  echo "Chrome or Chromium was not found. Set PUPPETEER_EXECUTABLE_PATH." >&2
  exit 1
fi

cd "${REPO_ROOT}"
export PUPPETEER_EXECUTABLE_PATH="${CHROME_BIN}"

# Every image is rendered into an empty directory and moved into place
# only once all of them exist: a step that writes nothing (Chrome can exit
# 0 without its screenshot) leaves no previous image for rendered.ts to
# record, and a failed render (offline, a registry error) leaves the
# committed images untouched. The directory is inside the checkout (and
# ignored), so each move is a rename on one filesystem.
OUT="$(mktemp -d "${REPO_ROOT}/.render.XXXXXX")"
trap 'rm -rf "${OUT}"' EXIT

# mermaid is pinned beside mermaid-cli, which accepts any mermaid ^11.14;
# a pin outside that range would install a second copy that mmdc loads
# instead, so the copy mmdc resolves is checked. Every mmdc run goes
# through the same pinned install.
mmdc_exec=(npm exec --yes --package "@mermaid-js/mermaid-cli@${MERMAID_CLI_VERSION}" --package "mermaid@${MERMAID_VERSION}" --)
mermaid_in_use="$("${mmdc_exec[@]}" \
  bash -c 'node -p "require(require.resolve(\"mermaid/package.json\", {paths: [process.argv[1]]})).version" "$(dirname "$(command -v mmdc)")/../@mermaid-js/mermaid-cli"')"
if [[ "${mermaid_in_use}" != "${MERMAID_VERSION}" ]]; then
  echo "mmdc loads mermaid ${mermaid_in_use}, not the pinned ${MERMAID_VERSION}." >&2
  exit 1
fi

render_diagram() {
  local stem="$1"
  local width="$2"
  "${mmdc_exec[@]}" mmdc -i "docs/architecture/${stem}.mmd" \
    -o "${OUT}/${stem}.svg" \
    -c "docs/architecture/mermaid-config.json" \
    -C "docs/architecture/mermaid.css" \
    -b "${SVG_BACKGROUND}" -w "${width}"
  "${mmdc_exec[@]}" mmdc -i "docs/architecture/${stem}.mmd" \
    -o "${OUT}/${stem}.png" \
    -c "docs/architecture/mermaid-config.json" \
    -C "docs/architecture/mermaid.css" \
    -b "${PNG_BACKGROUND}" -w "${width}" -s "${PNG_SCALE}"
}

render_diagram system-context "${SYSTEM_CONTEXT_WIDTH}"
render_diagram app-architecture "${APP_ARCHITECTURE_WIDTH}"
render_diagram backend-runtime "${BACKEND_RUNTIME_WIDTH}"
render_diagram site-functionality "${SITE_FUNCTIONALITY_WIDTH}"

node docs/architecture/site-access.ts "${OUT}/site-access.svg"
# Chrome logs harmless errors on a healthy run; its log is shown only when
# it failed or wrote no screenshot. The file URL is built by Node, so a
# path with #, ? or % in it still names the file.
access_url="$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "${OUT}/site-access.svg")"
chrome_status=0
"${CHROME_BIN}" \
  --headless=new \
  --disable-gpu \
  --hide-scrollbars \
  --force-device-scale-factor="${ACCESS_SCALE_FACTOR}" \
  --window-size="${ACCESS_WINDOW_SIZE}" \
  --screenshot="${OUT}/site-access.png" \
  "${access_url}" \
  >/dev/null 2>"${OUT}/chrome.log" || chrome_status=$?
if [[ ${chrome_status} -ne 0 || ! -s "${OUT}/site-access.png" ]]; then
  cat "${OUT}/chrome.log" >&2
  echo "Chrome exited ${chrome_status} and wrote no usable site-access.png." >&2
  exit 1
fi

# Moves the renders into place only if every image rendered, keeping each
# image whose inputs are unchanged since its committed render (a re-render
# differs only by rasterizer jitter), and lists what it replaced and kept.
node docs/architecture/rendered.ts place "${OUT}"
node docs/architecture/rendered.ts
node docs/architecture/verify.ts
