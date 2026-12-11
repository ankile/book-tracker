import { execFileSync, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';

// Whether an output was rendered from the current state of its inputs.
// Git does not keep file times, so on a fresh checkout they say nothing;
// history does. A committed output is fresh when its last commit contains
// each committed input's last change. An image changed since its last
// commit, or an input with uncommitted changes, is a local edit: the image
// must then be changed too, and written after the input was last written
// (both times were set on this machine, by the edit or the checkout).
export function renderedFrom(repositoryRoot: string, output: string, inputs: string[]): boolean {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const dirty = (path: string) => git('status', '--porcelain', '--', path) !== '';
  const lastCommit = (path: string) => git('log', '-1', '--format=%H', '--', path);
  const outputDirty = dirty(output);
  const outputCommit = lastCommit(output);
  return inputs.every((input) => {
    if (outputDirty || dirty(input)) return outputDirty && statSync(output).mtimeMs >= statSync(input).mtimeMs;
    const inputCommit = lastCommit(input);
    if (inputCommit === '' || outputCommit === '') return false;
    const { status } = spawnSync('git', ['merge-base', '--is-ancestor', inputCommit, outputCommit], { cwd: repositoryRoot });
    if (status !== 0 && status !== 1) throw new Error(`git merge-base --is-ancestor exited ${status}`);
    return status === 0;
  });
}
