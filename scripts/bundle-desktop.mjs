// Bundles the desktop application into apps/desktop/dist.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { builtInFiles } from './builtinfiles.mjs';
import { writeIcons } from '../apps/desktop/scripts/icon.mjs';

const desktop = join(dirname(dirname(fileURLToPath(import.meta.url))), 'apps', 'desktop');
const src = join(desktop, 'src');
const dist = join(desktop, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const common = { bundle: true, logLevel: 'warning', legalComments: 'none' };
await Promise.all([
  build({ ...common, entryPoints: { main: join(src, 'main.ts'), engine: join(src, 'engine.ts') }, outdir: dist, outExtension: { '.js': '.mjs' }, platform: 'node', format: 'esm', target: 'node24', define: builtInFiles(), external: ['electron'] }),
  // A sandboxed preload script must be CommonJS.
  build({ ...common, entryPoints: [join(src, 'preload.ts')], outfile: join(dist, 'preload.cjs'), platform: 'browser', format: 'cjs', target: 'chrome140', external: ['electron'] }),
  build({ ...common, entryPoints: [join(src, 'renderer.ts')], outfile: join(dist, 'renderer.js'), platform: 'browser', format: 'iife', target: 'chrome140' }),
]);
for (const file of ['index.html', 'style.css']) copyFileSync(join(src, file), join(dist, file));
writeIcons(join(dist, 'icons'));
copyFileSync(join(dist, 'icons', 'png', '256x256.png'), join(dist, 'icon.png'));
