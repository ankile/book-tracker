import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Whether each rendered image is the render of its current inputs, judged
// by content: render.sh records, for every image, a hash of the files it
// was rendered from and a hash of the image itself (MANIFEST), and
// verify.ts recomputes both. File times say nothing on a fresh checkout,
// and history cannot tell a re-render that produced the same bytes from
// none, nor a rebase that kept the wrong side's image; content can.

export const DIAGRAM_STEMS = ['system-context', 'app-architecture', 'backend-runtime', 'site-functionality'];
export const SHARED_STYLES = ['mermaid-config.json', 'mermaid.css'];
// Each image's size, scale and background and the mermaid and
// mermaid-cli versions, which render.sh sources, so an image is rendered
// from them too. render.sh's own logic and comments are not inputs.
export const RENDERER = 'render-settings.sh';
export const MANIFEST = 'rendered-from.json';

export interface RenderedImage {
  output: string;
  inputs: string[];
}

// Every image render.sh writes, relative to the architecture directory,
// with the files it is rendered from.
export function renderedImages(): RenderedImage[] {
  return [
    ...DIAGRAM_STEMS.flatMap((stem) =>
      ['svg', 'png'].map((extension) => ({ output: `${stem}.${extension}`, inputs: [`${stem}.mmd`, ...SHARED_STYLES, RENDERER] })),
    ),
    { output: 'site-access.svg', inputs: ['site-access.ts', RENDERER] },
    { output: 'site-access.png', inputs: ['site-access.svg', RENDERER] },
  ];
}

export type RenderManifest = Record<string, { inputs: string; output: string }>;

// A missing file throws: to the verifier, an image or input that is gone
// is an error, not a stale render (placeRenders checks for a missing
// image before hashing it). `locate` gives each path's file.
function digest(paths: string[], locate: (path: string) => string): string {
  const hash = createHash('sha256');
  for (const path of paths) {
    hash.update(path);
    hash.update('\0');
    hash.update(readFileSync(locate(path)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function renderManifest(directory: string, images: RenderedImage[] = renderedImages()): RenderManifest {
  const locate = (path: string) => join(directory, path);
  return Object.fromEntries(
    images.map(({ output, inputs }) => [output, { inputs: digest(inputs, locate), output: digest([output], locate) }]),
  );
}

export function recordRenders(directory: string, images: RenderedImage[] = renderedImages()): void {
  writeFileSync(join(directory, MANIFEST), `${JSON.stringify(renderManifest(directory, images), null, 2)}\n`);
}

// What is wrong with the recorded renders (nothing: every image is the
// render of its current inputs).
export function renderProblems(directory: string, images: RenderedImage[] = renderedImages()): string[] {
  const recorded = JSON.parse(readFileSync(join(directory, MANIFEST), 'utf8')) as RenderManifest;
  const current = renderManifest(directory, images);
  const problems: string[] = [];
  for (const { output, inputs } of images) {
    const record = recorded[output];
    if (record === undefined) {
      problems.push(`${output} has no render record in ${MANIFEST}; run render.sh`);
      continue;
    }
    if (record.inputs !== current[output].inputs) {
      problems.push(`${output} was not rendered from the current ${inputs.join(', ')}; run render.sh`);
    }
    if (record.output !== current[output].output) {
      problems.push(`${output} changed since render.sh rendered it; run render.sh`);
    }
  }
  for (const output of Object.keys(recorded)) {
    if (current[output] === undefined) problems.push(`${MANIFEST} records ${output}, which render.sh does not render`);
  }
  return problems;
}

// Moves render.sh's new renders from `rendered` into `directory`, all or
// none, and says which it replaced and which it kept. It keeps an image
// whose committed render is still the render of its inputs as they will
// be once the renders are in place: an input that is itself an image
// (site-access.svg, for site-access.png) is judged by the file that will
// be there, the new render when that image is replaced. Chrome's
// rasterizer is not deterministic to the byte (a PNG can differ in a few
// thousand anti-aliased pixels between identical runs), so a re-render of
// unchanged inputs would commit only that jitter. An image that is not
// committed, or a missing record, is replaced; a record that does not
// parse is an error.
export function placeRenders(directory: string, rendered: string, images: RenderedImage[] = renderedImages()): string[] {
  const outputs = images.map(({ output }) => output);
  for (const output of outputs) {
    const file = join(rendered, output);
    if (!existsSync(file) || statSync(file).size === 0) {
      throw new Error(`The render wrote no ${output}; the committed images are unchanged.`);
    }
  }
  for (const name of readdirSync(rendered).filter((name) => /\.(svg|png)$/.test(name))) {
    if (!outputs.includes(name)) {
      throw new Error(`The render wrote ${name}, which renderedImages() does not list; the committed images are unchanged.`);
    }
  }
  const manifest = join(directory, MANIFEST);
  const recorded = (existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {}) as RenderManifest;
  const decided = new Set<string>();
  const replaced = new Set<string>();
  const locate = (path: string) => {
    if (outputs.includes(path) && !decided.has(path)) {
      throw new Error(`An image is rendered from ${path}, which renderedImages() lists after it`);
    }
    return join(replaced.has(path) ? rendered : directory, path);
  };
  for (const { output, inputs } of images) {
    const record = recorded[output];
    const inputsDigest = digest(inputs, locate);
    const kept = record !== undefined
      && record.inputs === inputsDigest
      && existsSync(join(directory, output))
      && record.output === digest([output], (path) => join(directory, path));
    decided.add(output);
    if (!kept) replaced.add(output);
  }
  for (const output of replaced) renameSync(join(rendered, output), join(directory, output));
  return outputs.map((output) => `${replaced.has(output) ? 'replaced' : 'kept'} ${output}`);
}

// render.sh runs this: `place` to move its renders into place, then with
// no argument, to record. Recording takes whatever is on disk, so it is
// run only after a render; importing the module does nothing.
if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'place' && rest.length === 1) {
    process.stdout.write(placeRenders(import.meta.dirname, resolve(rest[0])).map((line) => `${line}\n`).join(''));
  } else if (command === undefined) recordRenders(import.meta.dirname);
  else throw new Error(`Usage: node rendered.ts [place <render directory>]; got ${process.argv.slice(2).join(' ')}`);
}
