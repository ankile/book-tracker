import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DIAGRAM_STEMS, MANIFEST, RENDERER, SHARED_STYLES, placeRenders, recordRenders, renderProblems, renderedImages, type RenderedImage,
} from '../docs/architecture/rendered.ts';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const architectureDir = fileURLToPath(new URL('../docs/architecture/', import.meta.url));

// A scratch directory with one diagram rendered from its source and a
// shared style, as render.sh leaves it.
function scratch() {
  const directory = mkdtempSync(join(tmpdir(), 'architecture-rendered-'));
  const write = (path: string, text: string) => writeFileSync(join(directory, path), text);
  write('diagram.mmd', 'graph a');
  write('style.css', 'x');
  write('diagram.svg', '<svg>a</svg>');
  const images: RenderedImage[] = [{ output: 'diagram.svg', inputs: ['diagram.mmd', 'style.css'] }];
  recordRenders(directory, images);
  return { directory, write, images, problems: () => renderProblems(directory, images), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('a recorded render is current, whatever the file times', () => {
  const repo = scratch();
  try {
    // A checkout may leave the image older than its source.
    utimesSync(join(repo.directory, 'diagram.svg'), 1_000, 1_000);
    utimesSync(join(repo.directory, 'diagram.mmd'), 2_000, 2_000);
    assert.deepEqual(repo.problems(), []);
  } finally {
    repo.cleanup();
  }
});

test('a source or shared style edited without a render is stale, and reverting it is not', () => {
  const repo = scratch();
  try {
    repo.write('diagram.mmd', 'graph b');
    assert.deepEqual(repo.problems(), ['diagram.svg was not rendered from the current diagram.mmd, style.css; run render.sh']);
    repo.write('diagram.mmd', 'graph a');
    assert.deepEqual(repo.problems(), [], 'back to what it was rendered from');
    repo.write('style.css', 'y');
    assert.deepEqual(repo.problems(), ['diagram.svg was not rendered from the current diagram.mmd, style.css; run render.sh']);
  } finally {
    repo.cleanup();
  }
});

// A re-render that produces the same bytes (a comment in the source, a
// description only the SVG shows) can be recorded; there is no image
// change to commit, and none is needed.
test('a re-render that writes the same image is current once recorded', () => {
  const repo = scratch();
  try {
    repo.write('diagram.mmd', 'graph a %% a comment');
    assert.equal(repo.problems().length, 1);
    recordRenders(repo.directory, repo.images);
    assert.deepEqual(repo.problems(), []);
  } finally {
    repo.cleanup();
  }
});

// A merge or rebase that keeps one side's image with the other side's
// record, or an image edited by hand.
test('an image that is not the one rendered is stale', () => {
  const repo = scratch();
  try {
    repo.write('diagram.svg', '<svg>b</svg>');
    assert.deepEqual(repo.problems(), ['diagram.svg changed since render.sh rendered it; run render.sh']);
  } finally {
    repo.cleanup();
  }
});

test('an unrecorded image, a record of no image, and a missing file are errors', () => {
  const repo = scratch();
  try {
    const more: RenderedImage[] = [...repo.images, { output: 'other.svg', inputs: ['diagram.mmd'] }];
    repo.write('other.svg', '<svg/>');
    assert.deepEqual(renderProblems(repo.directory, more), ['other.svg has no render record in rendered-from.json; run render.sh']);
    recordRenders(repo.directory, more);
    assert.deepEqual(repo.problems(), ['rendered-from.json records other.svg, which render.sh does not render']);
    rmSync(join(repo.directory, 'style.css'));
    assert.throws(() => repo.problems(), { code: 'ENOENT' });
  } finally {
    repo.cleanup();
  }
});

// A render directory beside a scratch directory whose PNG is rendered
// from its SVG, as site-access.png is, both recorded as current.
function placing() {
  const repo = scratch();
  const images: RenderedImage[] = [...repo.images, { output: 'diagram.png', inputs: ['diagram.svg'] }];
  repo.write('diagram.png', 'png a');
  recordRenders(repo.directory, images);
  const rendered = join(repo.directory, 'out');
  mkdirSync(rendered);
  const render = (path: string, text: string) => writeFileSync(join(rendered, path), text);
  const read = (path: string) => readFileSync(join(repo.directory, path), 'utf8');
  return { ...repo, images, rendered, render, read, place: () => placeRenders(repo.directory, rendered, images) };
}

test('placing keeps current renders and judges an image by the new render of an image it is rendered from', () => {
  const repo = placing();
  try {
    repo.render('diagram.svg', '<svg>a</svg>');
    repo.render('diagram.png', 'png jitter');
    assert.deepEqual(repo.place(), ['kept diagram.svg', 'kept diagram.png']);
    assert.equal(repo.read('diagram.png'), 'png a');
    // The source changed and with it the SVG: the PNG, though its record
    // matches the committed SVG, is not the render of the new one.
    repo.write('diagram.mmd', 'graph b');
    repo.render('diagram.svg', '<svg>b</svg>');
    repo.render('diagram.png', 'png b');
    assert.deepEqual(repo.place(), ['replaced diagram.svg', 'replaced diagram.png']);
    assert.deepEqual([repo.read('diagram.svg'), repo.read('diagram.png')], ['<svg>b</svg>', 'png b']);
    recordRenders(repo.directory, repo.images);
    // The source changed but the SVG did not: the PNG is still current.
    repo.write('diagram.mmd', 'graph b %% a comment');
    repo.render('diagram.svg', '<svg>b</svg>');
    repo.render('diagram.png', 'png jitter');
    assert.deepEqual(repo.place(), ['replaced diagram.svg', 'kept diagram.png']);
    assert.equal(repo.read('diagram.png'), 'png b');
  } finally {
    repo.cleanup();
  }
});

test('placing replaces a missing image, and every image when there is no record', () => {
  const repo = placing();
  try {
    repo.render('diagram.svg', '<svg>a</svg>');
    repo.render('diagram.png', 'png new');
    rmSync(join(repo.directory, 'diagram.png'));
    assert.deepEqual(repo.place(), ['kept diagram.svg', 'replaced diagram.png']);
    rmSync(join(repo.directory, MANIFEST));
    repo.render('diagram.png', 'png newer');
    assert.deepEqual(repo.place(), ['replaced diagram.svg', 'replaced diagram.png']);
    assert.equal(repo.read('diagram.png'), 'png newer');
  } finally {
    repo.cleanup();
  }
});

test('placing moves nothing when a render is missing or empty, unlisted, or the record is unreadable', () => {
  const repo = placing();
  try {
    const committed = () => [repo.read('diagram.svg'), repo.read('diagram.png')];
    const before = committed();
    repo.render('diagram.svg', '<svg>b</svg>');
    assert.throws(() => repo.place(), /^Error: The render wrote no diagram\.png; the committed images are unchanged\.$/);
    repo.render('diagram.png', '');
    assert.throws(() => repo.place(), /^Error: The render wrote no diagram\.png; the committed images are unchanged\.$/);
    repo.render('diagram.png', 'png b');
    for (const other of ['other.svg', 'other.png']) {
      repo.render(other, 'other');
      assert.throws(() => repo.place(), new RegExp(`^Error: The render wrote ${other.replace('.', '\\.')}, which renderedImages\\(\\) does not list; the committed images are unchanged\\.$`));
      rmSync(join(repo.rendered, other));
    }
    repo.write(MANIFEST, '<<<<<<< ours\n');
    assert.throws(() => repo.place(), SyntaxError);
    // An image listed before an image it is rendered from.
    recordRenders(repo.directory, repo.images);
    assert.throws(() => placeRenders(repo.directory, repo.rendered, [...repo.images].reverse()), /An image is rendered from diagram\.svg, which renderedImages\(\) lists after it/);
    // A failure deciding a later image, after an earlier one was found to
    // need replacing, still moves nothing.
    repo.write('diagram.mmd', 'graph b');
    const missingInput: RenderedImage[] = [repo.images[0], { output: 'diagram.png', inputs: ['diagram.svg', 'gone.cfg'] }];
    assert.throws(() => placeRenders(repo.directory, repo.rendered, missingInput), { code: 'ENOENT' });
    assert.deepEqual(committed(), before);
  } finally {
    repo.cleanup();
  }
});

// What each image is rendered from: a dropped input would let its edits
// go unnoticed.
test('every rendered image in the architecture docs is recorded with all its inputs', () => {
  const images = renderedImages();
  for (const stem of DIAGRAM_STEMS) {
    for (const extension of ['svg', 'png']) {
      assert.deepEqual(images.find((image) => image.output === `${stem}.${extension}`)?.inputs, [`${stem}.mmd`, ...SHARED_STYLES, RENDERER]);
    }
  }
  assert.deepEqual(SHARED_STYLES, ['mermaid-config.json', 'mermaid.css']);
  // The sizes, scales, backgrounds and mermaid versions render.sh sources;
  // its own logic and comments are not inputs.
  assert.equal(RENDERER, 'render-settings.sh');
  assert.deepEqual(images.find((image) => image.output === 'site-access.svg')?.inputs, ['site-access.ts', RENDERER]);
  assert.deepEqual(images.find((image) => image.output === 'site-access.png')?.inputs, ['site-access.svg', RENDERER]);
  const onDisk = readdirSync(architectureDir).filter((name) => /\.(svg|png)$/.test(name)).sort();
  assert.deepEqual(images.map((image) => image.output).sort(), onDisk);
  // The renderer sources the hashed settings, and records after it renders
  // and before it verifies. What it does on a failed or partial render is
  // run for real in architecture-render-script.test.ts.
  const render = readFileSync(join(architectureDir, 'render.sh'), 'utf8');
  assert.match(render, /\nsource "\$\{SCRIPT_DIR\}\/render-settings\.sh"\n/);
  assert.match(render, /\nnode docs\/architecture\/rendered\.ts place "\$\{OUT\}"\nnode docs\/architecture\/rendered\.ts\nnode docs\/architecture\/verify\.ts\n$/);
  const settings = readFileSync(join(architectureDir, RENDERER), 'utf8');
  assert.match(settings, /\nMERMAID_CLI_VERSION="\d+\.\d+\.\d+"\nMERMAID_VERSION="\d+\.\d+\.\d+"\nPUPPETEER_VERSION="\d+\.\d+\.\d+"\nCHROME_VERSION="\d+\.\d+\.\d+\.\d+"\n/);
  const verify = readFileSync(join(architectureDir, 'verify.ts'), 'utf8');
  assert.match(verify, /const renderProblemList = renderProblems\(architectureDir\);\s*assert\(renderProblemList\.length === 0, renderProblemList\.join\('\\n'\)\);/);
});

// The recorder runs as a script (render.sh), also through a symlinked
// path, and an import never records: verify.ts imports it, and recording
// there would bless whatever is on disk before checking it.
test('running the recorder records, through a symlinked path too, and importing it does not', () => {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'architecture-recorder-'));
  const real = join(scratchRoot, 'real');
  mkdirSync(real);
  symlinkSync(real, join(scratchRoot, 'link'));
  const directory = join(scratchRoot, 'link', 'architecture');
  try {
    cpSync(architectureDir, join(real, 'architecture'), { recursive: true });
    appendFileSync(join(directory, 'system-context.mmd'), '\n%% edited\n');
    assert.equal(renderProblems(directory).length, 2, 'the svg and png are stale');
    execFileSync(process.execPath, [join(directory, 'rendered.ts')]);
    assert.deepEqual(renderProblems(directory), []);
    appendFileSync(join(directory, 'system-context.mmd'), '%% again\n');
    const recorded = readFileSync(join(directory, MANIFEST));
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(directory, 'rendered.ts')).href)});`]);
    assert.deepEqual(readFileSync(join(directory, MANIFEST)), recorded);
    // A mistyped command, or place without its directory, is an error, not
    // a silent record or no-op.
    for (const args of [['plac', 'out'], ['place'], ['place', 'out', 'more']]) {
      assert.throws(
        () => execFileSync(process.execPath, [join(directory, 'rendered.ts'), ...args], { stdio: 'pipe' }),
        new RegExp(`Usage: node rendered\\.ts \\[place <render directory>\\]; got ${args.join(' ')}\\n`),
      );
    }
    assert.deepEqual(readFileSync(join(directory, MANIFEST)), recorded);
    // `place` moves a render directory's images in, keeping those whose
    // committed render is current: here all but the two of the source
    // edited since. The directory is resolved from the working directory.
    mkdirSync(join(scratchRoot, 'out'));
    for (const { output } of renderedImages()) writeFileSync(join(scratchRoot, 'out', output), `new ${output}`);
    const placed = execFileSync(process.execPath, [join(directory, 'rendered.ts'), 'place', 'out'], { cwd: scratchRoot, encoding: 'utf8' });
    assert.equal(placed, renderedImages().map(({ output }) => `${output.startsWith('system-context.') ? 'replaced' : 'kept'} ${output}\n`).join(''));
    assert.equal(readFileSync(join(directory, 'system-context.svg'), 'utf8'), 'new system-context.svg');
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

// import.meta.main, which the recorder's guard reads, exists from Node
// 22.18 and 24.2; 23.6 to 24.1 run .ts files without it.
test('the Node versions the app admits all have import.meta.main', () => {
  assert.equal(typeof import.meta.main, 'boolean');
  const pkg = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { engines: { node: string } };
  assert.equal(pkg.engines.node, '^22.18.0 || >=24.2.0');
  // npm ci checks the lockfile's copy (engine-strict in .npmrc).
  const lock = JSON.parse(readFileSync(join(repositoryRoot, 'package-lock.json'), 'utf8')) as { packages: Record<string, { engines: { node: string } }> };
  assert.equal(lock.packages[''].engines.node, pkg.engines.node);
  assert.match(readFileSync(join(repositoryRoot, '.npmrc'), 'utf8'), /^engine-strict=true$/m);
  assert.match(readFileSync(join(repositoryRoot, 'README.md'), 'utf8'), /- Node\.js 22\.18 or newer on the 22 line, or 24\.2 or newer\./);
});

// A checkout that converts line endings would hash other bytes than were
// rendered.
test('git converts no line endings in any file the architecture hashes cover', () => {
  const paths = [...new Set([MANIFEST, ...renderedImages().flatMap(({ output, inputs }) => [output, ...inputs])])]
    .map((path) => `docs/architecture/${path}`);
  const attributes = execFileSync('git', ['check-attr', 'text', '--', ...paths], { cwd: repositoryRoot, encoding: 'utf8' });
  const states = attributes.trim().split('\n').map((line) => line.split(': ').at(-1));
  assert.equal(states.length, paths.length);
  assert.deepEqual(new Set(states), new Set(['unset']));
});

test('the committed architecture docs verify', () => {
  const out = execFileSync(process.execPath, [join(architectureDir, 'verify.ts')], { encoding: 'utf8' });
  assert.match(out, /^Architecture docs verified: /);
});
