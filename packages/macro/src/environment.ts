import { platform } from 'node:os';
import { delimiter } from 'node:path';

/**
 * Environment for programs that the editor starts. An application opened from the
 * macOS Finder gets a short PATH without the folders of Homebrew and other tools.
 */
export function programEnvironment(): NodeJS.ProcessEnv {
  if (platform() === 'win32') return process.env;
  const folders = (process.env['PATH'] ?? '/usr/bin:/bin').split(delimiter);
  for (const extra of ['/opt/homebrew/bin', '/usr/local/bin']) if (!folders.includes(extra)) folders.push(extra);
  return { ...process.env, PATH: folders.join(delimiter) };
}
