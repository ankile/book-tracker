import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MANIFEST, renderedImages, renderProblems } from '../docs/architecture/rendered.ts';

// render.sh run for real in a scratch copy of what it and verify.ts read,
// with stand-ins for npm (mermaid-cli) and Chrome that write placeholder
// images or fail as each case asks: no network, no browser.
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const images = renderedImages().map(({ output }) => output);
const settings = readFileSync(join(repositoryRoot, 'docs/architecture/render-settings.sh'), 'utf8');
const pinnedMermaid = /\nMERMAID_VERSION="([^"]+)"/.exec(settings)?.[1];

// npm exec: the mermaid version check prints STUB_MERMAID; mmdc writes
// placeholder bytes to its -o path, unless STUB_SKIP names that file
// (written nothing, exit 0) or STUB_FAIL does (exit 1).
const npmStub = `#!/usr/bin/env bash
set -euo pipefail
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [[ "\${args[i]}" == "bash" ]]; then echo "\${STUB_MERMAID}"; exit 0; fi
  if [[ "\${args[i]}" == "-o" ]]; then out="\${args[i + 1]}"; fi
done
name="$(basename "\${out}")"
if [[ "\${STUB_FAIL:-}" == "\${name}" ]]; then echo "mmdc failed on \${name}" >&2; exit 1; fi
if [[ "\${STUB_SKIP:-}" == "\${name}" ]]; then exit 0; fi
echo "<svg>stub \${name}</svg>" > "\${out}"
`;
// Chrome: CHROME_MODE ok writes the screenshot; nofile exits 0 without
// it; fail exits 1; crash writes it and exits 1. Its log line shows
// whether render.sh passed it on, and it notes where it was told to write.
const chromeStub = `#!/usr/bin/env bash
echo "chrome log: \${CHROME_MODE}" >&2
for arg in "$@"; do
  case "\${arg}" in --screenshot=*) shot="\${arg#--screenshot=}";; esac
done
echo "\${shot}" >> "\${STUB_SHOTS}"
case "\${CHROME_MODE}" in
  ok) echo png > "\${shot}";;
  nofile) exit 0;;
  fail) exit 1;;
  crash) echo png > "\${shot}"; exit 1;;
esac
`;

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'render-script-'));
  for (const path of ['docs/architecture', 'src/routes', 'functions/src', '.firebaserc']) {
    cpSync(join(repositoryRoot, path), join(root, path), { recursive: true });
  }
  const bin = join(root, 'stub-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), npmStub);
  writeFileSync(join(bin, 'chrome'), chromeStub);
  chmodSync(join(bin, 'npm'), 0o755);
  chmodSync(join(bin, 'chrome'), 0o755);
  const architecture = join(root, 'docs/architecture');
  const snapshot = () => Object.fromEntries([...images, MANIFEST].map((name) => [name, readFileSync(join(architecture, name))]));
  const shots = join(root, 'stub-shots');
  writeFileSync(shots, '');
  const run = (env: Record<string, string>) => spawnSync('bash', [join(architecture, 'render.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PUPPETEER_EXECUTABLE_PATH: join(bin, 'chrome'), CHROME_MODE: 'ok', STUB_MERMAID: pinnedMermaid ?? '', STUB_SHOTS: shots, ...env },
  });
  // Where render.sh rendered: its temporary directory must be inside the
  // checkout, so moving the images into place is a rename on one disk.
  const renderDirectories = () => readFileSync(shots, 'utf8').trim().split('\n').filter(Boolean).map((shot) => join(shot, '..'));
  // render.sh's temporary directories, which it must always remove.
  const leftovers = () => readdirSync(root).filter((name) => name.startsWith('.render.'));
  return { root, architecture, snapshot, run, leftovers, renderDirectories, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const failures: Array<[string, Record<string, string>, RegExp]> = [
  ['mmdc fails on one image', { STUB_FAIL: 'backend-runtime.png' }, /mmdc failed on backend-runtime\.png/],
  ['mmdc exits 0 without one image', { STUB_SKIP: 'backend-runtime.png' }, /The render wrote no backend-runtime\.png; the committed images are unchanged\./],
  ['Chrome exits 0 without its screenshot', { CHROME_MODE: 'nofile' }, /chrome log: nofile\n[^]*Chrome exited 0 and wrote no usable site-access\.png\./],
  ['Chrome exits 1', { CHROME_MODE: 'fail' }, /chrome log: fail\n[^]*Chrome exited 1 and wrote no usable site-access\.png\./],
  ['Chrome writes a screenshot but exits 1', { CHROME_MODE: 'crash' }, /chrome log: crash\n[^]*Chrome exited 1 and wrote no usable site-access\.png\./],
  ['mmdc loads another mermaid than the pin', { STUB_MERMAID: '11.0.0' }, /mmdc loads mermaid 11\.0\.0, not the pinned /],
];
for (const [name, env, message] of failures) {
  test(`render.sh leaves the committed images untouched when ${name}`, () => {
    const repo = scratch();
    try {
      // An edited source, so every image would be replaced on success.
      appendFileSync(join(repo.architecture, 'mermaid.css'), '\n/* edited */\n');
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

test('render.sh replaces only the images whose inputs changed, records them and verifies', () => {
  const repo = scratch();
  try {
    assert.ok(pinnedMermaid !== undefined);
    const before = repo.snapshot();
    // Nothing changed: every committed render is kept, whatever the new
    // render's bytes (the stubs write placeholders).
    const unchanged = repo.run({});
    assert.equal(unchanged.status, 0, unchanged.stderr);
    assert.deepEqual(repo.snapshot(), before);
    assert.doesNotMatch(unchanged.stderr, /chrome log/, 'a healthy run keeps Chrome quiet');
    const [renderDirectory] = repo.renderDirectories();
    assert.equal(join(renderDirectory, '..'), join(repo.root), 'rendered inside the checkout');
    assert.match(renderDirectory, /\/\.render\.[A-Za-z0-9]{6}$/);
    // An image changed by hand, its inputs not: it is not the render of
    // them, so the new render replaces it.
    writeFileSync(join(repo.architecture, 'backend-runtime.png'), 'edited by hand');
    const repaired = repo.run({});
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(readFileSync(join(repo.architecture, 'backend-runtime.png'), 'utf8'), '<svg>stub backend-runtime.png</svg>\n');
    writeFileSync(join(repo.architecture, 'backend-runtime.png'), before['backend-runtime.png']);
    // Put back the committed render's record too.
    writeFileSync(join(repo.architecture, MANIFEST), before[MANIFEST]);
    // One diagram's source changed: its two images are replaced, the rest kept.
    appendFileSync(join(repo.architecture, 'system-context.mmd'), '\n%% edited\n');
    const edited = repo.run({});
    assert.equal(edited.status, 0, edited.stderr);
    const after = repo.snapshot();
    const replaced = images.filter((image) => !after[image].equals(before[image])).sort();
    assert.deepEqual(replaced, ['system-context.png', 'system-context.svg']);
    assert.equal(after['system-context.svg'].toString(), '<svg>stub system-context.svg</svg>\n');
    assert.deepEqual(renderProblems(repo.architecture), []);
    assert.deepEqual(repo.leftovers(), []);
  } finally {
    repo.cleanup();
  }
});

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
  assert.doesNotMatch(render, /(?:^|\s)-[wsb] (?!"\$\{)|--window-size=(?!"\$\{)|--force-device-scale-factor=(?!"\$\{)|@mermaid-js\/mermaid-cli@(?!\$\{)|"mermaid@(?!\$\{)/m);
});
