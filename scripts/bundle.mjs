// Builds dist/ispf.mjs and, when a C compiler exists, dist/native/ispf-rexx for this computer.
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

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
  logLevel: 'warning',
});
chmodSync(outfile, 0o755);
console.log(`Built ${outfile}`);

const script = join(root, 'native', 'regina-helper', 'build.sh');
const helper = join(root, 'dist', 'native', process.platform === 'win32' ? 'ispf-rexx.exe' : 'ispf-rexx');
// The shell splits CC into words, as build.sh does: it may be "ccache cc".
const compiler = spawnSync('sh', ['-c', '${CC:-cc} --version'], { stdio: 'ignore' });
if (compiler.status === 0) {
  const result = spawnSync('sh', [script, helper], { stdio: 'inherit' });
  if (result.status !== 0) {
    console.error('The REXX helper could not be built');
    process.exit(1);
  }
  console.log(`Built ${helper}`);
} else {
  console.warn('WARNING: no C compiler found, so the REXX helper was not built. REXX macros will not work.');
}
