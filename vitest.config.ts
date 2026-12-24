import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// The default folders for macros are in the home folder. No test may run or change what a user has there.
const home = mkdtempSync(join(tmpdir(), 'ispf-home-'));

export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 20000, env: { HOME: home, USERPROFILE: home } } });
