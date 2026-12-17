import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { SystemClipboard } from '@ispf/tui';

const folder = mkdtempSync(join(tmpdir(), 'ispf-clip-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let count = 0;
/** An environment whose only clipboard program is a shell script with this body. */
function withXclip(body: string): NodeJS.ProcessEnv {
  const file = join(folder, 'xclip');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return { DISPLAY: ':0', PATH: `${folder}:/bin:/usr/bin`, STORE: join(folder, `store${count++}`) };
}

describe.skipIf(process.platform === 'win32')('system clipboard', () => {
  test('text goes through unchanged', async () => {
    const env = withXclip('case "$3" in -in) cat > "$STORE";; *) cat "$STORE";; esac');
    const clipboard = new SystemClipboard(env, 'linux', undefined);
    const text = `é€😀 $(x) "'\n${'y'.repeat(300_000)}`;
    await clipboard.write(text);
    expect(await clipboard.read()).toBe(text);
  });
  test('output held open by another process does not block', async () => {
    const clipboard = new SystemClipboard(withXclip('printf hello; sleep 8 &'), 'linux', undefined);
    const start = Date.now();
    expect(await clipboard.read()).toBe('hello');
    expect(Date.now() - start).toBeLessThan(1500);
  });
  test('a hanging program ends after the limit, or at once when canceled', async () => {
    const clipboard = new SystemClipboard(withXclip('sleep 8 & wait'), 'linux', undefined);
    let start = Date.now();
    expect(await clipboard.read()).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(3000);
    start = Date.now();
    const reading = clipboard.read();
    expect(clipboard.cancel()).toBe(true);
    expect(await reading).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(500);
    expect(clipboard.cancel()).toBe(false);
  });
  test('without a program the last written text is kept and sent to the terminal', async () => {
    const sent: string[] = [];
    const clipboard = new SystemClipboard({}, 'linux', (s) => void sent.push(s));
    expect(await clipboard.read()).toBeUndefined();
    await clipboard.write('abc');
    expect(sent).toEqual(['\x1b]52;c;YWJj\x07']);
    expect(await clipboard.read()).toBe('abc');
  });
  test('a text too long for the terminal is reported', async () => {
    const sent: string[] = [];
    const clipboard = new SystemClipboard({}, 'linux', (s) => void sent.push(s));
    const long = 'x'.repeat(200_000);
    await expect(clipboard.write(long)).rejects.toThrow('too long');
    expect(sent).toEqual([]);
    expect(await clipboard.read()).toBe(long);
  });
});
