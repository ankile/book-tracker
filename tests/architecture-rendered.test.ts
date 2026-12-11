import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DIAGRAM_STEMS, SHARED_STYLES, recordRenders, renderProblems, renderedImages, type RenderedImage,
} from '../docs/architecture/rendered.ts';

const architectureDir = new URL('../docs/architecture/', import.meta.url).pathname;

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

test('a recorded render is current, whatever the file times or history', () => {
  const repo = scratch();
  try {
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
      assert.deepEqual(images.find((image) => image.output === `${stem}.${extension}`)?.inputs, [`${stem}.mmd`, ...SHARED_STYLES]);
    }
  }
  assert.deepEqual(SHARED_STYLES, ['mermaid-config.json', 'mermaid.css']);
  assert.deepEqual(images.find((image) => image.output === 'site-access.svg')?.inputs, ['site-access.ts']);
  assert.deepEqual(images.find((image) => image.output === 'site-access.png')?.inputs, ['site-access.svg']);
  const onDisk = readdirSync(architectureDir).filter((name) => /\.(svg|png)$/.test(name)).sort();
  assert.deepEqual(images.map((image) => image.output).sort(), onDisk);
  // The renderer records after it renders, and the verifier checks it.
  const render = readFileSync(join(architectureDir, 'render.sh'), 'utf8');
  assert.match(render, /\nnode docs\/architecture\/rendered\.ts\nnode docs\/architecture\/verify\.ts\n$/);
  const verify = readFileSync(join(architectureDir, 'verify.ts'), 'utf8');
  assert.match(verify, /const renderProblemList = renderProblems\(architectureDir\);\s*assert\(renderProblemList\.length === 0, renderProblemList\.join\('\\n'\)\);/);
});

test('the committed architecture docs verify', () => {
  const out = execFileSync(process.execPath, [join(architectureDir, 'verify.ts')], { encoding: 'utf8' });
  assert.match(out, /^Architecture docs verified: /);
});
