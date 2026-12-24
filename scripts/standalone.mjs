// Builds the terminal version as one program that needs no Node.js on the computer:
//   dist/ispf               for this computer
//   dist/linux-amd64/ispf   for Linux amd64
//
// It uses Node's "single executable application": the bundled editor and the two helper
// programs are placed inside a copy of the official Node.js program.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { builtInFiles } from './builtinfiles.mjs';
import { inject } from 'postject';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = join(root, 'node_modules', '.cache', 'ispf-node');

// The checksums are those of https://nodejs.org/dist/<version>/SHASUMS256.txt. Change both together.
const NODE = 'v24.24.0';
const CHECKSUMS = {
  'darwin-arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  'darwin-x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
  'linux-arm64': 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
  'linux-x64': 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
};
// Node looks for this mark in its own program to find out whether it carries an application.
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const host = `${process.platform}-${process.arch}`;
if (!(host in CHECKSUMS)) {
  console.error(`The single-file program cannot be built on ${host}`);
  process.exit(1);
}

/** Downloads the official Node.js for a system once and returns the path of its program. */
async function nodeProgram(system) {
  const name = `node-${NODE}-${system}`;
  const folder = join(cache, name);
  const program = join(folder, 'bin', 'node');
  if (existsSync(program)) return program;
  console.log(`Downloading Node.js ${NODE} for ${system}`);
  const response = await fetch(`https://nodejs.org/dist/${NODE}/${name}.tar.gz`);
  if (!response.ok) throw new Error(`Node.js could not be downloaded: ${response.status} ${response.statusText}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== CHECKSUMS[system]) {
    throw new Error(`The checksum of ${name}.tar.gz is wrong`);
  }
  mkdirSync(cache, { recursive: true });
  // Unpacked elsewhere first, so that an interrupted run does not leave half a program in the cache.
  const temp = mkdtempSync(join(cache, 'new-'));
  try {
    writeFileSync(join(temp, 'node.tar.gz'), archive);
    execFileSync('tar', ['-xzf', join(temp, 'node.tar.gz'), '-C', temp, `${name}/bin/node`, `${name}/LICENSE`]);
    rmSync(folder, { recursive: true, force: true });
    renameSync(join(temp, name), folder);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return program;
}

/**
 * Adds the application to a copy of Node.js. For Linux, postject warns that it cannot name
 * some note sections. They only describe the file and are not needed to run it, so that one
 * message is left out; every other one is shown.
 */
async function addApplication(program, blob, options) {
  const { warn, error } = console;
  const without = (print) => (...args) => {
    if (!/^warning: Can't find string offset for section name '\.note[.\d]*'\s*$/.test(String(args[0]))) print(...args);
  };
  console.warn = without(warn);
  console.error = without(error);
  try {
    await inject(program, 'NODE_SEA_BLOB', blob, options);
  } finally {
    Object.assign(console, { warn, error });
  }
}

function buildHelper(folder, out, target) {
  const script = join(root, 'native', folder, 'build.sh');
  execFileSync('sh', target ? [script, out, target] : [script, out], { stdio: 'inherit' });
}

const work = mkdtempSync(join(tmpdir(), 'ispf-standalone-'));
try {
  // Such a program must be a CommonJS script, which has no import.meta: the path of the
  // program itself takes its place.
  const main = join(work, 'ispf.cjs');
  await build({
    absWorkingDir: root,
    entryPoints: ['packages/cli/src/main.ts'],
    outfile: main,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    banner: { js: 'const programUrl = require("node:url").pathToFileURL(process.execPath).href, programFolder = require("node:path").dirname(process.execPath);' },
    define: { 'import.meta.url': 'programUrl', 'import.meta.dirname': 'programFolder', ...builtInFiles() },
    logLevel: 'warning',
  });

  const hostNode = await nodeProgram(host);
  const targets = [{ system: host, out: join(root, 'dist', 'ispf') }];
  if (host !== 'linux-x64') targets.push({ system: 'linux-x64', zig: 'x86_64-linux-gnu.2.17', out: join(root, 'dist', 'linux-amd64', 'ispf') });

  for (const { system, zig, out } of targets) {
    const folder = join(work, system);
    mkdirSync(folder);
    const assets = { 'ispf-rexx': join(folder, 'ispf-rexx'), 'ispf-pty': join(folder, 'ispf-pty') };
    buildHelper('regina-helper', assets['ispf-rexx'], zig);
    buildHelper('pty-helper', assets['ispf-pty'], zig);

    const config = join(folder, 'sea.json');
    const blob = join(folder, 'sea.blob');
    // No snapshot and no code cache: both work only on the system that made them.
    writeFileSync(config, JSON.stringify({
      main, output: blob, assets, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
    }));
    // The same Node.js version must write and read this file, so not the installed one.
    execFileSync(hostNode, ['--experimental-sea-config', config], { stdio: ['ignore', 'ignore', 'inherit'] });

    const program = join(folder, 'ispf');
    copyFileSync(await nodeProgram(system), program);
    chmodSync(program, 0o755);
    const mac = system.startsWith('darwin');
    // Adding data breaks the signature of Node.js, and Macs with Apple chips run nothing
    // without a valid one. "-" signs for use without a developer certificate.
    if (mac) execFileSync('codesign', ['--remove-signature', program]);
    await addApplication(program, readFileSync(blob), {
      sentinelFuse: FUSE, ...(mac && { machoSegmentName: 'NODE_SEA' }),
    });
    if (mac) execFileSync('codesign', ['--sign', '-', program], { stdio: ['ignore', 'ignore', 'pipe'] });

    // A running editor keeps the old file, because the name is moved to a new one.
    mkdirSync(dirname(out), { recursive: true });
    const temp = `${out}.${process.pid}.tmp`;
    try {
      copyFileSync(program, temp);
      renameSync(temp, out);
    } finally {
      rmSync(temp, { force: true });
    }
    console.log(`Built ${out}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
