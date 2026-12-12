#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# The settings every image is rendered with (hashed by rendered.ts).
source "${SCRIPT_DIR}/render-settings.sh"

cd "${REPO_ROOT}"

# Every image is rendered into an empty directory and moved into place
# only once all of them exist: a step that writes nothing (Chrome can exit
# 0 without its screenshot) leaves no previous image for rendered.ts to
# record, and a failed render (offline, a registry error) leaves the
# committed images untouched. The directory is inside the checkout (and
# ignored), so each move is a rename on one filesystem.
OUT="$(mktemp -d "${REPO_ROOT}/.render.XXXXXX")"
trap 'rm -rf "${OUT}"' EXIT

# mermaid and puppeteer (the browser driver mmdc uses) are pinned beside
# mermaid-cli, which accepts any mermaid ^11.14 and puppeteer ^23 || ^24 ||
# ^25; a pin outside those ranges would install a second copy that mmdc
# loads instead, so the copies mmdc resolves are checked, with the Chrome
# that puppeteer drives. Every mmdc run goes through the same pinned install.
mmdc_exec=(npm exec --yes --package "@mermaid-js/mermaid-cli@${MERMAID_CLI_VERSION}" --package "mermaid@${MERMAID_VERSION}" --package "puppeteer@${PUPPETEER_VERSION}" --)
in_use="$("${mmdc_exec[@]}" \
  bash -c 'node -p "const from = {paths: [process.argv[1]]}; [\"mermaid\", \"puppeteer\"].map((name) => require(require.resolve(name + \"/package.json\", from)).version).concat(require(require.resolve(\"puppeteer\", from)).PUPPETEER_REVISIONS.chrome).join(\" \")" "$(dirname "$(command -v mmdc)")/../@mermaid-js/mermaid-cli"')"
pinned="${MERMAID_VERSION} ${PUPPETEER_VERSION} ${CHROME_VERSION}"
if [[ "${in_use}" != "${pinned}" ]]; then
  echo "mmdc loads mermaid, puppeteer and Chrome ${in_use}, not the pinned ${pinned}." >&2
  exit 1
fi

# The browser: Chrome for Testing at CHROME_VERSION, downloaded once into
# puppeteer's cache. mmdc and the site-access screenshot both use it,
# whatever PUPPETEER_EXECUTABLE_PATH was set to before.
chrome_installed="$("${mmdc_exec[@]}" puppeteer browsers install "chrome@${CHROME_VERSION}" | tail -n 1)"
CHROME_BIN="${chrome_installed#"chrome@${CHROME_VERSION} "}"
if [[ "${CHROME_BIN}" == "${chrome_installed}" ]]; then
  echo "puppeteer did not install chrome@${CHROME_VERSION}: ${chrome_installed}" >&2
  exit 1
fi
# read drops the trailing space Chrome prints after its version.
read -r chrome_version < <("${CHROME_BIN}" --version)
if [[ "${chrome_version}" != "Google Chrome for Testing ${CHROME_VERSION}" ]]; then
  echo "${CHROME_BIN} is ${chrome_version}, not Chrome for Testing ${CHROME_VERSION}." >&2
  exit 1
fi
export PUPPETEER_EXECUTABLE_PATH="${CHROME_BIN}"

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
