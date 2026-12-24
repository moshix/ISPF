import { basename } from 'node:path';
import { CommandError } from '@ispf/core';
import type { DialogTestHost } from './host.ts';
import { logOf } from './traces.ts';

/**
 * Option 7.5, LOG: the ISPF log of this editor in Browse, with all its commands. It has the records of
 * the traces of option 7.7 and those of the LOG service. The view is a copy: what is logged later is
 * there when the option is chosen again.
 */
export async function openLog(host: DialogTestHost, rest: string): Promise<void> {
  if (rest) throw new CommandError('Invalid option', 'The log has no options');
  const log = logOf(host);
  const problem = log.takeProblem();
  const lines = await log.lines().catch((e: unknown): string[] => {
    throw new CommandError('Log cannot be read', e instanceof Error ? e.message : String(e));
  });
  if (!lines.length) throw new CommandError('Log data set empty', problem ?? 'Nothing was logged since the editor was started. Traces are defined in option 7 of Dialog Test.');
  host.browse(`LOG - ${basename(log.path ?? '')}`, problem ? [...lines, '', `*** ${problem}`] : lines);
}
