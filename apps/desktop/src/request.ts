/** What a window should open. It travels from the `ispf` command to the running application. */
export interface OpenRequest {
  /** An absolute path or a data set name; without it the primary menu is shown. */
  readonly file?: string;
  /** `file` is an exact path: blanks and quotes belong to it, and it is never a data set name. */
  readonly exact?: boolean;
  readonly cwd: string;
  readonly browse: boolean;
  readonly line?: number;
  readonly col?: number;
  readonly newWindow: boolean;
  /** Private socket or named pipe that is told when the window opens and closes. */
  readonly notify?: string;
}

const PREFIX = '--ispf-request=';

/** Lines sent to the `notify` address. */
export const OPENED = 'opened';
export const CLOSED = 'closed';

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0x7fffffff;
const optional = (v: unknown, test: (x: unknown) => boolean): boolean => v === undefined || test(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\0');

export function isOpenRequest(v: unknown): v is OpenRequest {
  return isRecord(v) && isText(v['cwd']) && typeof v['browse'] === 'boolean' && typeof v['newWindow'] === 'boolean'
    && optional(v['file'], isText) && optional(v['exact'], (x) => typeof x === 'boolean') && optional(v['line'], isCount) && optional(v['col'], isCount) && optional(v['notify'], isText);
}

/** One argument without spaces or quotes, so that no shell or system rewrites it. */
export function requestArgument(request: OpenRequest): string {
  return PREFIX + Buffer.from(JSON.stringify(request), 'utf8').toString('base64url');
}

export function findRequest(argv: readonly string[]): OpenRequest | undefined {
  const arg = argv.find((a) => a.startsWith(PREFIX));
  if (!arg) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(arg.slice(PREFIX.length), 'base64url').toString('utf8'));
    return isOpenRequest(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
