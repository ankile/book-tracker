import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderedFrom } from '../docs/architecture/freshness.ts';

// A scratch repository with a diagram source and its rendered image.
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'architecture-freshness-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  const source = join(root, 'diagram.mmd');
  const output = join(root, 'diagram.svg');
  const write = (path: string, text: string) => writeFileSync(path, text);
  const commit = (...paths: string[]) => { git('add', ...paths); git('commit', '-q', '-m', 'change'); };
  // A time from this machine's past, as a fresh checkout may leave either file with.
  const age = (path: string, seconds: number) => utimesSync(path, seconds, seconds);
  return { root, source, output, write, commit, age, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('an image committed with its source is fresh whatever times the checkout left', () => {
  const repo = scratch();
  try {
    repo.write(repo.source, 'a');
    repo.write(repo.output, 'A');
    repo.commit(repo.source, repo.output);
    // A fresh checkout may write the image before its source.
    repo.age(repo.output, 1_000);
    repo.age(repo.source, 2_000);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), true);
    // A later commit of the image alone keeps it fresh.
    repo.write(repo.output, 'A2');
    repo.commit(repo.output);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), true);
  } finally {
    repo.cleanup();
  }
});

test('a source committed after its image makes the image stale', () => {
  const repo = scratch();
  try {
    repo.write(repo.source, 'a');
    repo.write(repo.output, 'A');
    repo.commit(repo.source, repo.output);
    repo.write(repo.source, 'b');
    repo.commit(repo.source);
    // Even when the checkout's times say otherwise.
    repo.age(repo.source, 1_000);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), false);
  } finally {
    repo.cleanup();
  }
});

test('an edited source needs an image rendered after it', () => {
  const repo = scratch();
  try {
    repo.write(repo.source, 'a');
    repo.write(repo.output, 'A');
    repo.commit(repo.source, repo.output);
    repo.write(repo.source, 'b');
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), false, 'not rendered since the edit');
    // A checkout that rewrote the committed image after the edit leaves it
    // newer, yet it is still the render of the old source.
    repo.age(repo.source, 500);
    repo.age(repo.output, 600);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), false, 'the committed image, however new its time');
    repo.age(repo.source, 1_000);
    repo.write(repo.output, 'B');
    repo.age(repo.output, 2_000);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), true, 'rendered after the edit');
    repo.age(repo.source, 3_000);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), false, 'edited again after rendering');
  } finally {
    repo.cleanup();
  }
});

test('a re-rendered image is fresh until an input changes after it', () => {
  const repo = scratch();
  try {
    repo.write(repo.source, 'a');
    repo.write(repo.output, 'A');
    repo.commit(repo.source, repo.output);
    // Re-rendered after the source was written, not yet committed.
    repo.age(repo.source, 500);
    repo.write(repo.output, 'A2');
    repo.age(repo.output, 1_000);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source]), true);
    // Shared styles changed and committed after that render.
    const shared = join(repo.root, 'shared.css');
    repo.write(shared, 'x');
    repo.commit(shared);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source, shared]), false, 'rendered before the shared change');
    repo.write(repo.output, 'A3');
    repo.commit(repo.output);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source, shared]), true);
    repo.write(shared, 'y');
    repo.commit(shared);
    assert.equal(renderedFrom(repo.root, repo.output, [repo.source, shared]), false, 'a shared input changed since');
  } finally {
    repo.cleanup();
  }
});
