// Builds dist/ispf.mjs and, when a C compiler exists, the helper programs in dist/native for this computer.
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { builtInFiles } from './builtinfiles.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outfile = join(root, 'dist', 'ispf.mjs');

await build({
  absWorkingDir: root,
  entryPoints: ['packages/cli/src/main.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: '#!/usr/bin/env node' },
  define: builtInFiles(),
  logLevel: 'warning',
});
chmodSync(outfile, 0o755);
console.log(`Built ${outfile}`);

const suffix = process.platform === 'win32' ? '.exe' : '';
// The shell splits CC into words, as the build scripts do: it may be "ccache cc".
const compiler = spawnSync('sh', ['-c', '${CC:-cc} --version'], { stdio: 'ignore' });
if (compiler.status === 0) {
  for (const [folder, name] of [['regina-helper', 'ispf-rexx'], ['pty-helper', 'ispf-pty']]) {
    const helper = join(root, 'dist', 'native', name + suffix);
    const result = spawnSync('sh', [join(root, 'native', folder, 'build.sh'), helper], { stdio: 'inherit' });
    if (result.status !== 0) {
      console.error(`The helper ${name} could not be built`);
      process.exit(1);
    }
    console.log(`Built ${helper}`);
  }
} else {
  console.warn('WARNING: no C compiler found, so the helper programs were not built. REXX macros and commands in option 6 will not work.');
}
