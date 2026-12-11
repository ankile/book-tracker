import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

// A missing file throws: an image or input that is gone is an error, not
// a stale render.
function digest(directory: string, paths: string[]): string {
  const hash = createHash('sha256');
  for (const path of paths) {
    hash.update(path);
    hash.update('\0');
    hash.update(readFileSync(join(directory, path)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function renderManifest(directory: string, images: RenderedImage[] = renderedImages()): RenderManifest {
  return Object.fromEntries(
    images.map(({ output, inputs }) => [output, { inputs: digest(directory, inputs), output: digest(directory, [output]) }]),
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

// The images whose committed render is still the render of their current
// inputs. Chrome's rasterizer is not deterministic to the byte (a PNG can
// differ in a few thousand anti-aliased pixels between identical runs), so
// render.sh keeps these instead of committing that jitter.
export function freshImages(directory: string, images: RenderedImage[] = renderedImages()): string[] {
  const recorded = JSON.parse(readFileSync(join(directory, MANIFEST), 'utf8')) as RenderManifest;
  const current = renderManifest(directory, images);
  return images
    .map(({ output }) => output)
    .filter((output) => recorded[output]?.inputs === current[output].inputs && recorded[output].output === current[output].output);
}

// render.sh runs this: `fresh` before moving its renders into place, then
// with no argument after, to record. Recording takes whatever is on disk,
// so it is run only after a render; importing the module does nothing.
if (import.meta.main) {
  const [command] = process.argv.slice(2);
  if (command === 'fresh') process.stdout.write(freshImages(import.meta.dirname).map((output) => `${output}\n`).join(''));
  else if (command === undefined) recordRenders(import.meta.dirname);
  else throw new Error(`Usage: node rendered.ts [fresh]; got ${command}`);
}
