import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DIAGRAM_STEMS, MANIFEST, RENDERER, SHARED_STYLES, recordRenders, renderProblems, renderedImages, type RenderedImage,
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
  // render.sh holds the sizes, scales, backgrounds and mermaid-cli version.
  assert.equal(RENDERER, 'render.sh');
  assert.deepEqual(images.find((image) => image.output === 'site-access.svg')?.inputs, ['site-access.ts', RENDERER]);
  assert.deepEqual(images.find((image) => image.output === 'site-access.png')?.inputs, ['site-access.svg', RENDERER]);
  const onDisk = readdirSync(architectureDir).filter((name) => /\.(svg|png)$/.test(name)).sort();
  assert.deepEqual(images.map((image) => image.output).sort(), onDisk);
  // The renderer records after it renders, and the verifier checks it.
  const render = readFileSync(join(architectureDir, 'render.sh'), 'utf8');
  assert.match(render, /\nnode docs\/architecture\/rendered\.ts\nnode docs\/architecture\/verify\.ts\n$/);
  // It removes every image before rendering, so a step that writes nothing
  // leaves nothing for the record to bless.
  const removal = /\nrm -f docs\/architecture\/\{([a-z,-]+)\}\.\{svg,png\}\n/.exec(render);
  assert.ok(removal !== null, 'render.sh removes the images first');
  assert.ok(render.indexOf(removal[0]) < render.indexOf('render_diagram system-context'), 'before the first render');
  const removed = removal[1].split(',').flatMap((stem) => [`${stem}.svg`, `${stem}.png`]).sort();
  assert.deepEqual(removed, images.map((image) => image.output).sort());
  // Chrome's screenshot errors are shown, not discarded.
  assert.match(render, /\/site-access\.svg" \\\n {2}>\/dev\/null\n/);
  const verify = readFileSync(join(architectureDir, 'verify.ts'), 'utf8');
  assert.match(verify, /const renderProblemList = renderProblems\(architectureDir\);\s*assert\(renderProblemList\.length === 0, renderProblemList\.join\('\\n'\)\);/);
});

// The recorder runs as a script (render.sh), also through a symlinked
// path (macOS keeps the temporary directory behind /var -> /private/var),
// and an import never records: verify.ts imports it, and recording there
// would bless whatever is on disk before checking it.
test('running the recorder records, through a symlinked path too, and importing it does not', () => {
  const directory = join(mkdtempSync(join(tmpdir(), 'architecture-recorder-')), 'architecture');
  try {
    cpSync(architectureDir, directory, { recursive: true });
    appendFileSync(join(directory, 'system-context.mmd'), '\n%% edited\n');
    assert.equal(renderProblems(directory).length, 2, 'the svg and png are stale');
    execFileSync(process.execPath, [join(directory, 'rendered.ts')]);
    assert.deepEqual(renderProblems(directory), []);
    appendFileSync(join(directory, 'system-context.mmd'), '%% again\n');
    const recorded = readFileSync(join(directory, MANIFEST));
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(directory, 'rendered.ts')).href)});`]);
    assert.deepEqual(readFileSync(join(directory, MANIFEST)), recorded);
  } finally {
    rmSync(join(directory, '..'), { recursive: true, force: true });
  }
});

// A checkout that converts line endings would hash other bytes than were
// rendered.
test('git converts no line endings in the architecture docs', () => {
  const attributes = execFileSync('git', ['check-attr', 'text', '--', 'docs/architecture/system-context.mmd', 'docs/architecture/rendered-from.json', 'docs/architecture/site-access.svg'], { cwd: repositoryRoot, encoding: 'utf8' });
  assert.deepEqual(attributes.trim().split('\n').map((line) => line.split(': ').at(-1)), ['unset', 'unset', 'unset']);
});

test('the committed architecture docs verify', () => {
  const out = execFileSync(process.execPath, [join(architectureDir, 'verify.ts')], { encoding: 'utf8' });
  assert.match(out, /^Architecture docs verified: /);
});
