import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DIAGRAM_STEMS, MANIFEST, renderedImages, renderProblems } from '../docs/architecture/rendered.ts';

// render.sh run for real in a scratch copy of what it and verify.ts read,
// with stand-ins for npm, mermaid-cli and Chrome that write placeholder
// images or fail as each case asks: no network, no browser. The scratch
// root's name has a space and a #, which a file URL must escape.
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const images = renderedImages().map(({ output }) => output);
const settings = readFileSync(join(repositoryRoot, 'docs/architecture/render-settings.sh'), 'utf8');
const setting = (name: string) => new RegExp(`\\n${name}="?([^"\\n]+?)"?\\n`).exec(settings)?.[1];
const pinnedMermaidCli = setting('MERMAID_CLI_VERSION');
const pinnedMermaid = setting('MERMAID_VERSION');
const pinnedPuppeteer = setting('PUPPETEER_VERSION');
const pinnedChrome = setting('CHROME_VERSION');

// npm: logs its arguments (tab-separated, one call a line) to STUB_NPM_LOG,
// then runs what follows -- with the stand-in install's .bin first on
// PATH, as npm exec does.
const npmStub = `#!/usr/bin/env bash
set -euo pipefail
(IFS=$'\\t'; echo "$*") >> "\${STUB_NPM_LOG}"
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [[ "\${args[i]}" == "--" ]]; then break; fi
done
PATH="\${STUB_MODULES}/.bin:\${PATH}" exec "\${args[@]:i+1}"
`;
// mmdc: logs the browser it was given to STUB_MMDC_BROWSERS, then writes
// placeholder bytes to its -o path, unless STUB_SKIP names that file
// (written nothing, exit 0) or STUB_FAIL does (exit 1).
const mmdcStub = `#!/usr/bin/env bash
set -euo pipefail
echo "\${PUPPETEER_EXECUTABLE_PATH}" >> "\${STUB_MMDC_BROWSERS}"
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [[ "\${args[i]}" == "-o" ]]; then out="\${args[i + 1]}"; fi
done
name="$(basename "\${out}")"
if [[ "\${STUB_FAIL:-}" == "\${name}" ]]; then echo "mmdc failed on \${name}" >&2; exit 1; fi
if [[ "\${STUB_SKIP:-}" == "\${name}" ]]; then exit 0; fi
echo "<svg>stub \${name}</svg>" > "\${out}"
`;
// puppeteer's CLI: \`browsers install chrome@<version>\` prints progress,
// then the browser and where it is, as the real one does: the stand-in
// Chrome, or STUB_INSTALLED instead of that last line.
const puppeteerStub = `#!/usr/bin/env bash
set -euo pipefail
[[ "$1 $2" == "browsers install" ]]
echo "Downloading \${3}"
echo "\${STUB_INSTALLED:-\${3} \${STUB_CHROME}}"
`;
// Chrome: --version answers STUB_CHROME_VERSION, with the trailing space
// the real one prints. Otherwise it refuses a URL that does not name the SVG beside its screenshot
// (in render.sh's directory). Then CHROME_MODE ok writes the screenshot;
// nofile exits 0 without it; fail exits 1; crash writes it and exits 1.
// Its log line shows whether render.sh passed it on; it logs its
// arguments (tab-separated) to STUB_CHROME_ARGS and where it was told to
// write to STUB_SHOTS.
const chromeStub = `#!/usr/bin/env bash
if [[ "$*" == "--version" ]]; then echo "Google Chrome for Testing \${STUB_CHROME_VERSION} "; exit 0; fi
echo "chrome log: \${CHROME_MODE}" >&2
(IFS=$'\\t'; echo "$*") >> "\${STUB_CHROME_ARGS}"
for arg in "$@"; do
  case "\${arg}" in --screenshot=*) shot="\${arg#--screenshot=}";; esac
done
echo "\${shot}" >> "\${STUB_SHOTS}"
url="\${@: -1}"
page="$(node -p 'require("node:url").fileURLToPath(process.argv[1])' "\${url}")"
if [[ ! -f "\${page}" || "\${page}" != "$(dirname "\${shot}")/site-access.svg" ]]; then
  echo "chrome: \${url} is not the rendered site-access.svg" >&2; exit 3
fi
case "\${CHROME_MODE}" in
  ok) echo png > "\${shot}";;
  nofile) exit 0;;
  fail) exit 1;;
  crash) echo png > "\${shot}"; exit 1;;
esac
`;

function writeExecutable(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'render script #'));
  for (const path of ['docs/architecture', 'src/routes', 'functions/src', '.firebaserc']) {
    cpSync(join(repositoryRoot, path), join(root, path), { recursive: true });
  }
  const bin = join(root, 'stub-bin');
  writeExecutable(join(bin, 'npm'), npmStub);
  writeExecutable(join(bin, 'chrome'), chromeStub);
  // The install npm exec would make: mmdc and puppeteer on .bin,
  // mermaid-cli, and the pinned mermaid and puppeteer beside it, which
  // names the Chrome it drives.
  const modules = join(root, 'stub-install/node_modules');
  writeExecutable(join(modules, '.bin/mmdc'), mmdcStub);
  writeExecutable(join(modules, '.bin/puppeteer'), puppeteerStub);
  const writePackage = (directory: string, name: string, version: string, chrome?: string) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
    if (chrome !== undefined) writeFileSync(join(directory, 'index.js'), `module.exports = { PUPPETEER_REVISIONS: { chrome: ${JSON.stringify(chrome)} } };`);
  };
  writePackage(join(modules, '@mermaid-js/mermaid-cli'), '@mermaid-js/mermaid-cli', pinnedMermaidCli ?? '');
  writePackage(join(modules, 'mermaid'), 'mermaid', pinnedMermaid ?? '');
  writePackage(join(modules, 'puppeteer'), 'puppeteer', pinnedPuppeteer ?? '', pinnedChrome ?? '');
  // A second copy inside mermaid-cli, which mmdc would load instead.
  const nest = (name: string, version: string, chrome?: string) =>
    writePackage(join(modules, '@mermaid-js/mermaid-cli/node_modules', name), name, version, chrome);
  // The pinned puppeteer, but driving another Chrome.
  const puppeteerDrives = (chrome: string) => writePackage(join(modules, 'puppeteer'), 'puppeteer', pinnedPuppeteer ?? '', chrome);
  const architecture = join(root, 'docs/architecture');
  const snapshot = () => Object.fromEntries([...images, MANIFEST].map((name) => [name, readFileSync(join(architecture, name))]));
  const shots = join(root, 'stub-shots');
  const npmLog = join(root, 'stub-npm-log');
  const chromeArgs = join(root, 'stub-chrome-args');
  const mmdcBrowsers = join(root, 'stub-mmdc-browsers');
  writeFileSync(mmdcBrowsers, '');
  writeFileSync(shots, '');
  writeFileSync(npmLog, '');
  writeFileSync(chromeArgs, '');
  const run = (env: Record<string, string> = {}) => spawnSync('bash', [join(architecture, 'render.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
      // Set elsewhere, as on a machine with puppeteer configured: render.sh
      // must not use it.
      PUPPETEER_EXECUTABLE_PATH: join(root, 'some-other-chrome'),
      CHROME_MODE: 'ok',
      STUB_CHROME: join(bin, 'chrome'),
      STUB_CHROME_VERSION: pinnedChrome ?? '',
      STUB_MMDC_BROWSERS: mmdcBrowsers,
      STUB_MODULES: modules,
      STUB_NPM_LOG: npmLog,
      STUB_CHROME_ARGS: chromeArgs,
      STUB_SHOTS: shots,
      ...env,
    },
  });
  // Where render.sh rendered: its temporary directory must be inside the
  // checkout, so moving the images into place is a rename on one disk.
  const renderDirectories = () => readFileSync(shots, 'utf8').trim().split('\n').filter(Boolean).map((shot) => join(shot, '..'));
  const calls = (log: string) => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split('\t'));
  const npmCalls = () => calls(npmLog);
  const chromeCalls = () => calls(chromeArgs);
  const mmdcBrowserLog = () => readFileSync(mmdcBrowsers, 'utf8').trim().split('\n');
  // render.sh's temporary directories, which it must always remove.
  const leftovers = () => readdirSync(root).filter((name) => name.startsWith('.render.'));
  return { root, architecture, snapshot, run, bin, nest, puppeteerDrives, leftovers, renderDirectories, npmCalls, chromeCalls, mmdcBrowserLog, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

type Repo = ReturnType<typeof scratch>;
const failures: Array<[string, Record<string, string>, RegExp, ((repo: Repo) => void)?]> = [
  ['mmdc fails on one image', { STUB_FAIL: 'backend-runtime.png' }, /mmdc failed on backend-runtime\.png/],
  ['mmdc exits 0 without one image', { STUB_SKIP: 'backend-runtime.png' }, /The render wrote no backend-runtime\.png; the committed images are unchanged\./],
  ['Chrome exits 0 without its screenshot', { CHROME_MODE: 'nofile' }, /chrome log: nofile\n[^]*Chrome exited 0 and wrote no usable site-access\.png\./],
  ['Chrome exits 1', { CHROME_MODE: 'fail' }, /chrome log: fail\n[^]*Chrome exited 1 and wrote no usable site-access\.png\./],
  ['Chrome writes a screenshot but exits 1', { CHROME_MODE: 'crash' }, /chrome log: crash\n[^]*Chrome exited 1 and wrote no usable site-access\.png\./],
  ['mmdc loads another mermaid than the pin', {}, /mmdc loads mermaid, puppeteer and Chrome 11\.0\.0 \S+ \S+, not the pinned /, (repo) => repo.nest('mermaid', '11.0.0')],
  ['mmdc loads another puppeteer than the pin', {}, /mmdc loads mermaid, puppeteer and Chrome \S+ 24\.0\.0 130\.0\.0\.0, not the pinned /, (repo) => repo.nest('puppeteer', '24.0.0', '130.0.0.0')],
  ['the pinned puppeteer drives another Chrome than CHROME_VERSION', {}, /mmdc loads mermaid, puppeteer and Chrome \S+ \S+ 130\.0\.0\.0, not the pinned /, (repo) => repo.puppeteerDrives('130.0.0.0')],
  ['puppeteer installs no Chrome', { STUB_INSTALLED: 'Error: download failed' }, /puppeteer did not install chrome@\S+: Error: download failed/],
  ['the installed Chrome is another version', { STUB_CHROME_VERSION: '130.0.0.0' }, /is Google Chrome for Testing 130\.0\.0\.0, not Chrome for Testing /],
];
for (const [name, env, message, setup] of failures) {
  test(`render.sh leaves the committed images untouched when ${name}`, () => {
    const repo = scratch();
    try {
      // Edited settings, so every image would be replaced on success.
      appendFileSync(join(repo.architecture, 'render-settings.sh'), '\n# edited\n');
      setup?.(repo);
      const before = repo.snapshot();
      const result = repo.run(env);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, message);
      assert.deepEqual(repo.snapshot(), before);
      assert.deepEqual(repo.leftovers(), []);
    } finally {
      repo.cleanup();
    }
  });
}

const changedImages = (before: Record<string, Buffer>, after: Record<string, Buffer>) =>
  images.filter((image) => !after[image].equals(before[image])).sort();
// render.sh's output: what it replaced and kept, then the verifier's line.
function assertPlaced(stdout: string, replaced: string[]) {
  const placed = images.map((image) => `${replaced.includes(image) ? 'replaced' : 'kept'} ${image}\n`).join('');
  assert.equal(stdout.slice(0, placed.length), placed);
  assert.match(stdout.slice(placed.length), /^Architecture docs verified: [^\n]*\n$/);
}

test('render.sh keeps every committed image when nothing changed, and runs mmdc through the pinned install', () => {
  const repo = scratch();
  try {
    assert.ok(pinnedMermaid !== undefined && pinnedMermaidCli !== undefined && pinnedPuppeteer !== undefined && pinnedChrome !== undefined);
    const before = repo.snapshot();
    // Every committed render is kept, whatever the new render's bytes (the
    // stubs write placeholders), and render.sh says so.
    const result = repo.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(repo.snapshot(), before);
    assertPlaced(result.stdout, []);
    assert.doesNotMatch(result.stderr, /chrome log/, 'a healthy run keeps Chrome quiet');
    const [renderDirectory] = repo.renderDirectories();
    assert.equal(join(renderDirectory, '..'), join(repo.root), 'rendered inside the checkout');
    assert.match(renderDirectory, /\/\.render\.[A-Za-z0-9]{6}$/);
    assert.deepEqual(repo.leftovers(), []);
    // The version check and every mmdc run use the same pinned install;
    // mmdc gets every hashed input, and each image its own settings: they
    // are hashed, render.sh is not, so a flag that strays from them would
    // change no image until an unrelated source edit.
    const pinned = ['exec', '--yes', '--package', `@mermaid-js/mermaid-cli@${pinnedMermaidCli}`, '--package', `mermaid@${pinnedMermaid}`, '--package', `puppeteer@${pinnedPuppeteer}`, '--'];
    const calls = repo.npmCalls();
    for (const call of calls) assert.deepEqual(call.slice(0, pinned.length), pinned, call.join(' '));
    const commands = calls.map((call) => call.slice(pinned.length));
    assert.equal(commands[0][0], 'bash');
    const mmdcRuns = commands.slice(2);
    assert.deepEqual(mmdcRuns.map((command) => command[0]), Array(8).fill('mmdc'));
    const flag = (command: string[], name: string) => command[command.indexOf(name) + 1];
    assert.deepEqual(
      mmdcRuns.map((command) => `${flag(command, '-i')} ${flag(command, '-o').split('/').at(-1)}`),
      DIAGRAM_STEMS.flatMap((stem) => ['svg', 'png'].map((extension) => `docs/architecture/${stem}.mmd ${stem}.${extension}`)),
    );
    for (const command of mmdcRuns) {
      const stem = flag(command, '-i').replace(/^docs\/architecture\/|\.mmd$/g, '');
      const png = flag(command, '-o').endsWith('.png');
      assert.equal(flag(command, '-c'), 'docs/architecture/mermaid-config.json');
      assert.equal(flag(command, '-C'), 'docs/architecture/mermaid.css');
      const width = setting(`${stem.toUpperCase().replaceAll('-', '_')}_WIDTH`);
      assert.ok(width !== undefined, stem);
      assert.equal(flag(command, '-w'), width, command.join(' '));
      assert.equal(flag(command, '-b'), setting(png ? 'PNG_BACKGROUND' : 'SVG_BACKGROUND'), command.join(' '));
      if (png) assert.equal(flag(command, '-s'), setting('PNG_SCALE'), command.join(' '));
      else assert.ok(!command.includes('-s'), command.join(' '));
    }
    // Chrome for Testing at the pinned version, installed through the
    // pinned puppeteer, runs mmdc and the screenshot.
    assert.deepEqual(commands[1], ['puppeteer', 'browsers', 'install', `chrome@${pinnedChrome}`]);
    assert.deepEqual(repo.mmdcBrowserLog(), Array(8).fill(join(repo.bin, 'chrome')));
    const [chrome] = repo.chromeCalls();
    assert.equal(repo.chromeCalls().length, 1);
    assert.deepEqual(chrome.slice(0, -1), [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      `--force-device-scale-factor=${setting('ACCESS_SCALE_FACTOR')}`,
      `--window-size=${setting('ACCESS_WINDOW_SIZE')}`,
      `--screenshot=${join(renderDirectory, 'site-access.png')}`,
    ]);
  } finally {
    repo.cleanup();
  }
});

// Each change, the images render.sh must replace, and those whose bytes
// that changes: the site-access generator is deterministic, so its SVG is
// replaced with the same bytes unless its source changed.
const everyImage = [...images].sort();
const allButAccessSvg = everyImage.filter((image) => image !== 'site-access.svg');
const replacements: Array<[string, (repo: Repo) => void, string[], string[]]> = [
  // Not the render of its inputs any more, which are unchanged.
  ['an image edited by hand', (repo) => writeFileSync(join(repo.architecture, 'backend-runtime.png'), 'edited by hand'), ['backend-runtime.png'], ['backend-runtime.png']],
  ['a deleted image', (repo) => rmSync(join(repo.architecture, 'backend-runtime.png')), ['backend-runtime.png'], ['backend-runtime.png']],
  ['an edited diagram source', (repo) => appendFileSync(join(repo.architecture, 'system-context.mmd'), '\n%% edited\n'), ['system-context.png', 'system-context.svg'], ['system-context.png', 'system-context.svg']],
  // The PNG is rendered from the SVG, which the edit changes: the PNG is
  // judged by the new SVG, not the committed one it replaces.
  ['an edited site-access.ts', (repo) => {
    const path = join(repo.architecture, 'site-access.ts');
    const source = readFileSync(path, 'utf8');
    assert.ok(source.includes("'Through the edit-book dialog'"));
    writeFileSync(path, source.replace("'Through the edit-book dialog'", "'Through the edit book dialog'"));
  }, ['site-access.png', 'site-access.svg'], ['site-access.png', 'site-access.svg']],
  // A comment changes no SVG byte, so the PNG rendered from it is kept.
  ['a comment added to site-access.ts', (repo) => appendFileSync(join(repo.architecture, 'site-access.ts'), '\n// edited\n'), ['site-access.svg'], []],
  // With no record, nothing is known to be current: how to re-render all.
  ['a deleted render record', (repo) => rmSync(join(repo.architecture, MANIFEST)), everyImage, allButAccessSvg],
  ['edited render settings', (repo) => appendFileSync(join(repo.architecture, 'render-settings.sh'), '\n# edited\n'), everyImage, allButAccessSvg],
];
for (const [name, change, replaced, changed] of replacements) {
  test(`render.sh replaces only the images it must after ${name}, records them and verifies`, () => {
    const repo = scratch();
    try {
      const before = repo.snapshot();
      change(repo);
      const result = repo.run();
      assert.equal(result.status, 0, result.stderr);
      assertPlaced(result.stdout, replaced);
      assert.deepEqual(changedImages(before, repo.snapshot()), changed);
      assert.deepEqual(renderProblems(repo.architecture), []);
      assert.deepEqual(repo.leftovers(), []);
    } finally {
      repo.cleanup();
    }
  });
}

// The site-access generator writes where render.sh tells it, never over
// the committed SVG by default.
test('site-access.ts needs its output path', () => {
  const result = spawnSync(process.execPath, [join(repositoryRoot, 'docs/architecture/site-access.ts')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Usage: node site-access\.ts <output\.svg>/);
});

// Every render setting is used, and render.sh hard-codes none: a literal
// flag value would change the images without changing the hashed settings.
test('render.sh takes every size, scale and background from the hashed settings', () => {
  const render = readFileSync(join(repositoryRoot, 'docs/architecture/render.sh'), 'utf8');
  const names = [...settings.matchAll(/^([A-Z_]+)=/gm)].map((match) => match[1]);
  assert.ok(names.length >= 10, names.join());
  for (const name of names) assert.ok(render.includes(`\${${name}}`), `render.sh does not use ${name}`);
  assert.doesNotMatch(render, /(?:^|\s)-[wsb] (?!"\$\{)|--window-size=(?!"\$\{)|--force-device-scale-factor=(?!"\$\{)|@mermaid-js\/mermaid-cli@(?!\$\{)|"mermaid@(?!\$\{)|"puppeteer@(?!\$\{)|"chrome@(?!\$\{)/m);
});
