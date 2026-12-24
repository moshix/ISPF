/** The point that every dialog service passes, and the ISPF log. No editor and no Regina is needed. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DIALOG_SERVICES, DialogCancelled, DialogTrace, readValue, showValue, traced,
  type Breakpoint, type BreakpointStop, type DialogCall, type StopAnswer, type TraceContext, type VariableWatch,
} from '../../packages/macro/src/dialogtrace.ts';
import { IspfLog } from '../../packages/macro/src/ispflog.ts';

const CONTEXT: TraceContext = { application: 'ISR', program: 'F1', screen: '1' };
const call = (text: string, more: Partial<DialogCall> = {}): DialogCall => ({ ...CONTEXT, environment: 'ISPEXEC', text, origin: 'DIALOG', ...more });
const point = (service: string, when: Breakpoint['when'] = 'BOTH', more: Partial<Breakpoint> = {}): Breakpoint => ({ service, when, active: true, qualification: [], ...more });

/** A trace whose records are in `records`, and whose stops are answered by `answer`. */
function world(answer: (stop: BreakpointStop) => StopAnswer | Promise<StopAnswer> = () => ({ kind: 'go' })): { trace: DialogTrace; records: string[]; stops: BreakpointStop[]; order: string[] } {
  const records: string[] = [];
  const stops: BreakpointStop[] = [];
  const order: string[] = [];
  const trace = new DialogTrace({
    trace: (_, rows) => { for (const [summary, detail] of rows) { records.push(`${summary}|${detail}`); order.push(summary.trim()); } },
  }, { application: 'ISR', program: 'TEST', screen: '1' });
  trace.onStop = async (stop) => { stops.push(stop); order.push(`stop ${stop.when}`); return answer(stop); };
  return { trace, records, stops, order };
}
const works = (rc = 0) => async (): Promise<{ rc: number }> => ({ rc });

describe('what costs nothing', () => {
  it('does not even make the call without a definition', async () => {
    const { trace } = world();
    let made = 0;
    const make = (): DialogCall => { made++; return call('VGET X'); };
    expect(await traced(undefined, make, works(4))).toEqual({ rc: 4 });
    expect(await traced(trace, make, async (watch) => ({ rc: watch ? 1 : 0 }))).toEqual({ rc: 0 });
    expect(made).toBe(0);
    trace.breakpointList = [point('VGET', 'BOTH', { active: false })];
    expect(trace.enabled).toBe(false);
    trace.breakpointList = [point('VGET')];
    expect(trace.enabled).toBe(true);
    trace.onStop = undefined;
    expect(trace.enabled).toBe(false);
  });
  it('forgets everything at the end', () => {
    const { trace } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    trace.breakpointList = [point('VGET')];
    trace.clear();
    expect([trace.enabled, trace.functionTraces, trace.variableTraces, trace.breakpointList]).toEqual([false, [], [], []]);
  });
});

describe('function traces', () => {
  it('writes BEGIN and END with the return code', async () => {
    const { trace, records } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    await trace.run(call('DISPLAY PANEL(XYZ)'), works(8));
    expect(records).toEqual(['DISPLAY. BEGIN...|ISPEXEC DISPLAY PANEL(XYZ)', 'DISPLAY. END.....|ISPEXEC DISPLAY PANEL(XYZ)', '  ..RETURN CODE (8)|']);
  });
  it('marks what Dialog Test calls, which has no ISPEXEC', async () => {
    const { trace, records } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    await trace.run(call('VGET X', { origin: 'TEST' }), works());
    expect(records[0]).toBe('VGET.... BEGIN... TEST|VGET X');
  });
  it.each([
    ['another function', { function: 'F2', active: true, services: [] }, 0],
    ['the function in any case', { function: 'F1', active: true, services: [] }, 3],
    ['another service', { active: true, services: ['VPUT'] }, 0],
    ['an inactive line', { active: false, services: [] }, 0],
  ])('looks at %s', async (_, line, count) => {
    const { trace, records } = world();
    // Keeps the trace enabled for the inactive line.
    trace.functionTraces = [line, { function: 'NOBODY', active: true, services: [] }];
    await trace.run(call('VGET X', { program: 'f1' }), works());
    expect(records).toHaveLength(count);
  });
  it('writes one set of records when two lines match', async () => {
    const { trace, records } = world();
    trace.functionTraces = [{ active: true, services: [] }, { function: 'F1', active: true, services: ['VGET'] }];
    await trace.run(call('VGET X'), works());
    expect(records).toHaveLength(3);
  });
  it('traces edit requests only when ISREDIT is named', async () => {
    const { trace, records } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    await trace.run(call('LINE 1 = X', { environment: 'ISREDIT' }), works());
    expect(records).toEqual([]);
    trace.functionTraces = [{ active: true, services: ['ISREDIT'] }];
    await trace.run(call('LINE 1 = X', { environment: 'ISREDIT' }), works());
    expect(records).toHaveLength(3);
  });
  it('ends the records of a service that throws', async () => {
    const { trace, records } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    await expect(trace.run(call('VGET X'), async () => { throw new Error('gone'); })).rejects.toThrow('gone');
    expect(records.at(-1)).toBe('  ..INTERRUPTED|');
  });
});

describe('variable traces', () => {
  const use = async (trace: DialogTrace, act: (watch: VariableWatch | undefined) => void, more: Partial<DialogCall> = {}): Promise<void> => {
    await trace.run(call('VPUT X', more), async (watch) => { act(watch); return { rc: 0 }; });
  };
  it('tells a change from a store of the same value', async () => {
    const { trace, records } = world();
    trace.variableTraces = [{ active: true }];
    await use(trace, (watch) => { watch?.stored('S', 'X', 'a', undefined); watch?.stored('S', 'X', 'a', 'a'); watch?.read('F', 'x', 'a'); });
    expect(records).toEqual([
      'X....... POOL(S) ....|VALUE(a)', '  ..CHG by VPUT|', 'X....... POOL(S) ....|VALUE(a)', '  ..PUT by VPUT|', 'X....... POOL(F) ....|VALUE(a)', '  ..GET by VPUT|',
    ]);
  });
  it.each([
    [{ variable: 'X' }, 3], [{ variable: 'Y' }, 0], [{ pool: 'S' }, 2], [{ operation: 'PUT' }, 2], [{ operation: 'CHG' }, 1], [{ operation: 'GET' }, 1], [{ function: 'F2' }, 0],
  ] as const)('obeys %o', async (line, count) => {
    const { trace, records } = world();
    trace.variableTraces = [{ ...line, active: true }];
    await use(trace, (watch) => { watch?.stored('S', 'X', 'b', 'a'); watch?.stored('S', 'X', 'b', 'b'); watch?.read('P', 'X', 'b'); });
    expect(records).toHaveLength(count * 2);
  });
  it('gives no watch without a variable trace, and none after the service', async () => {
    const { trace } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    await use(trace, (watch) => { expect(watch).toBeUndefined(); });
    trace.variableTraces = [{ active: true }];
    await use(trace, (watch) => { expect(trace.watching).toBe(watch); });
    expect(trace.watching).toBeUndefined();
  });
  it('masks hidden fields, and shows control characters as hexadecimal', async () => {
    const { trace, records } = world();
    trace.variableTraces = [{ active: true }];
    trace.hide(['pw']);
    await use(trace, (watch) => { watch?.read('F', 'PW', 'secret'); watch?.read('F', 'A', 'x\ny'); });
    trace.changed('F', 'PW', 'secret');
    expect(records.join('\n')).not.toContain('secret');
    expect(records).toContain("A....... POOL(F) ....|VALUE(X'780A79')");
  });
  it('masks the value of a hidden field in other variables and in calls', async () => {
    const { trace, records } = world();
    trace.variableTraces = [{ active: true }];
    trace.functionTraces = [{ active: true, services: [] }];
    trace.hide(['PW'], ["o'Neil.1", undefined, ' ', 'ab']);
    await trace.run(call("SELECT CMD(LOGON O''NEIL.1 AB o'Neil-1)"), async (watch) => { watch?.read('F', 'X', "is o'neil.1!"); watch?.read('F', 'Y', 'ab'); return { rc: 0 }; });
    // A short value counts only when it is the whole text, and a dot is only a dot.
    expect(records[0]).toBe("SELECT.. BEGIN...|ISPEXEC SELECT CMD(LOGON ******** AB o'Neil-1)");
    expect(records).toContain('X....... POOL(F) ....|VALUE(is ********!)');
    expect(records).toContain('Y....... POOL(F) ....|VALUE(********)');
    trace.clear();
    trace.variableTraces = [{ active: true }];
    trace.changed('F', 'PW', 'ab');
    expect(records.at(-2)).toContain('VALUE(ab)');
  });
  it('looks only at the start of a huge value', async () => {
    const { trace, records } = world();
    trace.variableTraces = [{ active: true }];
    await use(trace, (watch) => { watch?.read('F', 'X', '😀'.repeat(1_000_000)); });
    expect(records[0]?.length).toBeLessThan(5000);
    expect(records[0]).not.toContain("X'");
    expect(records[0]?.isWellFormed()).toBe(true);
  });
  it('writes a change of option 7.3 without a service', () => {
    const { trace, records } = world();
    trace.variableTraces = [{ active: true }];
    trace.changed('P', 'X', undefined);
    expect(records).toEqual(['X....... POOL(P) TEST|VALUE()', '  ..CHG|']);
  });
});

describe('breakpoints', () => {
  it('stops before and after, in the right order with the trace', async () => {
    const { trace, order, stops } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    trace.breakpointList = [point('VGET'), point('VGET', 'BEFORE')];
    await trace.run(call('VGET X'), async () => { order.push('service'); return { rc: 8 }; });
    expect(order).toEqual(['VGET.... BEGIN...', 'stop BEFORE', 'service', 'stop AFTER', 'VGET.... END.....', '..RETURN CODE (8)']);
    expect(stops.map((s) => s.rc)).toEqual([undefined, 8]);
  });
  it('stops for one return code only, and gives the changed one to the program and the log', async () => {
    const { trace, stops, records } = world(() => ({ kind: 'go', rc: 0 }));
    trace.functionTraces = [{ active: true, services: [] }];
    trace.breakpointList = [point('TBGET', 8)];
    expect(await trace.run(call('TBGET T'), works(0))).toEqual({ rc: 0 });
    expect(stops).toHaveLength(0);
    expect(await trace.run(call('TBGET T'), works(8))).toEqual({ rc: 0 });
    expect(stops).toHaveLength(1);
    expect(records.at(-1)).toBe('  ..RETURN CODE (0)|');
  });
  it('ignores a return code that comes from a stop before the service', async () => {
    const { trace } = world(() => ({ kind: 'go', rc: 12 }));
    trace.breakpointList = [point('VGET', 'BEFORE')];
    expect(await trace.run(call('VGET X'), works(4))).toEqual({ rc: 4 });
  });
  it('keeps what else is in the result', async () => {
    const { trace } = world(() => ({ kind: 'go', rc: 3 }));
    trace.breakpointList = [point('VGET', 'AFTER')];
    expect(await trace.run(call('VGET X'), async () => ({ rc: 0, set: 'kept' }))).toEqual({ rc: 3, set: 'kept' });
  });
  it.each([
    ['SELECT PGM(ABC) PARM(1 5)', 'SELECT', ['ABC', '5'], true],
    ['SELECT PGM(ABC) PARM(1 6)', 'SELECT', ['ABC', '5'], false],
    ["SELECT PGM(ABC) PARM(1 '6')", 'SELECT', ['pgm', '6'], true],
    ['DISPLAY PANEL(XYZ)', 'DISPLAY', ['MSG'], false],
    ['DISPLAY PANEL(XYZ) MSG()', 'DISPLAY', ['MSG'], false],
    ['DISPLAY PANEL(XYZ) MSG(ABC0001)', 'DISPLAY', ['MSG'], true],
    ['DISPLAY PANEL(XYZ) MSG(ABC0001)', 'DISPLAY', ['ABC0001', 'xyz'], true],
    ['TBOPEN T NOWRITE', 'TBOPEN', ['NOWRITE'], true],
    ['VGET (A B)', 'VGET', ['B'], true],
    ['VGET (AB)', 'VGET', ['B'], false],
  ] as const)('compares %s with the qualification of %s %j', async (text, service, qualification, stopped) => {
    const { trace, stops } = world();
    trace.breakpointList = [point(service, 'BEFORE', { qualification })];
    await trace.run(call(text), works());
    expect(stops).toHaveLength(stopped ? 1 : 0);
  });
  it.each(['VGET (X', 'VGET X)', 'NOSUCH X'])('does not stop for the malformed call %s, and writes only END', async (text) => {
    const { trace, stops, records } = world();
    trace.functionTraces = [{ active: true, services: [] }];
    trace.breakpointList = [point('VGET')];
    await trace.run(call(text), works(20));
    expect(stops).toHaveLength(0);
    expect(records.map((r) => r.split('|')[0])).toEqual([expect.stringContaining('END.....'), '  ..RETURN CODE (20)']);
  });
  it('never stops for what the user calls in Dialog Test, or for another function', async () => {
    const { trace, stops } = world();
    trace.breakpointList = [point('VGET', 'BOTH', { function: 'F2' })];
    await trace.run(call('VGET X'), works());
    await trace.run(call('VGET X', { program: 'F2', origin: 'TEST' }), works());
    expect(stops).toHaveLength(0);
  });
  it('obeys a definition that was made while the program waits', async () => {
    const { trace, stops } = world((stop) => { if (stop.when === 'BEFORE') trace.breakpointList = [point('VGET', 'AFTER')]; return { kind: 'go' }; });
    trace.breakpointList = [point('VGET', 'BEFORE')];
    await trace.run(call('VGET X'), works());
    expect(stops.map((s) => s.when)).toEqual(['BEFORE', 'AFTER']);
  });
  it('cancels before the service runs, with an error that is no return code', async () => {
    const { trace, records } = world(() => ({ kind: 'cancel' }));
    trace.functionTraces = [{ active: true, services: [] }];
    trace.breakpointList = [point('VGET', 'BEFORE')];
    let ran = false;
    await expect(trace.run(call('VGET X'), async () => { ran = true; return { rc: 0 }; })).rejects.toBeInstanceOf(DialogCancelled);
    expect(ran).toBe(false);
    expect(records.at(-1)).toBe('  ..CANCELED|');
    expect(trace.level).toBe(0);
  });
  it('counts programs that wait inside of each other, and names the innermost one', async () => {
    const seen: unknown[] = [];
    const { trace } = world(async (stop) => {
      seen.push([stop.level, trace.level, trace.context.program]);
      if (stop.level === 1) await trace.run(call('VGET Y', { program: 'F2' }), works());
      return { kind: 'go' };
    });
    trace.breakpointList = [point('VGET', 'BEFORE')];
    await trace.run(call('VGET X'), works());
    expect(seen).toEqual([[1, 1, 'F1'], [2, 2, 'F2']]);
    expect(trace.context.program).toBe('TEST');
  });
  it('knows the services of a dialog', () => {
    for (const name of ['DISPLAY', 'SELECT', 'TBDISPL', 'LOG', 'ISREDIT']) expect(DIALOG_SERVICES.has(name), name).toBe(true);
  });
});

describe('values that cannot be shown', () => {
  it.each(['plain', '日本語 😀', '', 'a\u0000b', '\u{FEFF}x\n', "X'41'"])('gives %j again', (value) => {
    expect(readValue(showValue(value))).toBe(value);
  });
  it.each(["X'4'", "X'0G'", "X'FF'"])('refuses %s', (text) => { expect(readValue(text)).toBeUndefined(); });
});

// ------------------------------------------------------------------- the log

const folder = (): string => mkdtempSync(join(tmpdir(), 'ispf-log-'));
const now = (): Date => new Date(2026, 11, 24, 9, 3);

describe('the ISPF log', () => {
  it('makes no file before the first record, and then one for its user only', async () => {
    const dir = join(folder(), 'log');
    const log = new IspfLog(dir, { now, user: 'ME' });
    expect(await log.lines()).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    log.message('SHORT', 'THE LONG TEXT');
    const lines = await log.lines();
    expect(lines[0]).toMatch(/^Time {16}\*\*\* ISPF transaction log \*\*\* {24}Userid: ME/);
    // The summary starts in column 9, and the detail in column 36.
    expect(lines.at(-1)).toBe(`09:03   ${'SHORT'.padEnd(24)} - THE LONG TEXT`);
    expect(lines.at(-1)?.indexOf('THE LONG')).toBe(35);
    if (process.platform !== 'win32') expect(statSync(log.path ?? '').mode & 0o777).toBe(0o600);
    log.close();
  });
  it('writes a header only when the function changes', async () => {
    const log = new IspfLog(folder(), { now });
    for (const program of ['F1', 'F1', 'F2', 'F1']) log.trace({ ...CONTEXT, program }, [['A', 'b']]);
    const headers = (await log.lines()).filter((l) => l.includes('DIALOG TRACE'));
    expect(headers.map((l) => /FUNCTION\((\w+)\)/.exec(l)?.[1])).toEqual(['F1', 'F2', 'F1']);
    log.close();
  });
  it('cuts the values of a trace after two lines, without breaking a character', async () => {
    const log = new IspfLog(folder(), { now });
    log.trace(CONTEXT, [['V', '日'.repeat(300)]]);
    const lines = (await log.lines()).filter((l) => l.includes('日'));
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.slice(35))).toEqual(['日'.repeat(39), '日'.repeat(39)]);
    log.close();
  });
  it('lets no value make a record of its own', async () => {
    const log = new IspfLog(folder(), { now });
    log.message('A\nB', 'x\r\n09:03   FALSE\u2028y\u001b[2J');
    expect((await log.lines()).at(-1)).toBe(`09:03   ${'A.B'.padEnd(24)} - x..09:03   FALSE.y.[2J`);
    log.close();
  });
  it('stops at its limit, and says so once', async () => {
    const log = new IspfLog(folder(), { now, limit: 3000 });
    for (let i = 0; i < 100; i++) log.message('RECORD', String(i));
    const lines = await log.lines();
    expect(lines.filter((l) => l.includes('Log is full'))).toHaveLength(1);
    expect(lines.at(-1)).toContain('Log is full');
    expect(statSync(log.path ?? '').size).toBeLessThanOrEqual(3000);
    expect(log.takeProblem()).toContain('full');
    expect(log.takeProblem()).toBeUndefined();
    log.close();
  });
  it('never throws when the folder cannot be written', async () => {
    const dir = folder();
    // A file in the place of the folder fails on every system, and for root too.
    writeFileSync(join(dir, 'log'), '');
    const log = new IspfLog(join(dir, 'log'), { now });
    expect(() => log.message('A', 'b')).not.toThrow();
    expect(log.takeProblem()).toContain('cannot be written');
    expect(await log.lines()).toEqual([]);
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('never throws for a read-only folder', () => {
    const dir = folder();
    chmodSync(dir, 0o500);
    const log = new IspfLog(dir, { now });
    log.trace(CONTEXT, [['A', 'b']]);
    chmodSync(dir, 0o700);
    expect(log.takeProblem()).toContain('cannot be written');
    expect(readdirSync(dir)).toEqual([]);
  });
  it('gives two writers a file each', async () => {
    const dir = folder();
    const [a, b] = [new IspfLog(dir, { now }), new IspfLog(dir, { now })];
    for (let i = 0; i < 20; i++) { a.message('A', `a${i}`); b.message('B', `b${i}`); }
    expect(a.path).not.toBe(b.path);
    expect((await a.lines()).some((l) => / b\d+$/.test(l))).toBe(false);
    expect((await b.lines()).filter((l) => / b\d+$/.test(l))).toHaveLength(20);
    a.close(); b.close();
  });

  /** Ten files of processes; the one with the number `oldest` was written first. */
  const full = (dir: string, owner: (slot: number) => string): void => {
    for (let slot = 0; slot < 10; slot++) {
      const path = join(dir, `SPFLOG${slot}.LIST`);
      writeFileSync(path, `Time  Userid: X  Process: ${owner(slot)}\nold ${slot}\n`);
      const time = new Date(Date.now() - (slot === 3 ? 5000 : 1000 + slot) * 1000);
      utimesSync(path, time, time);
    }
  };
  it('replaces the oldest file of an editor that has ended', () => {
    const dir = folder();
    // No process can have this number.
    full(dir, () => `99999999 ${hostname()}`);
    const log = new IspfLog(dir, { now });
    log.message('NEW', '');
    expect(log.path).toBe(join(dir, 'SPFLOG3.LIST'));
    expect(readdirSync(dir)).toHaveLength(10);
    expect(readFileSync(join(dir, 'SPFLOG4.LIST'), 'utf8')).toContain('old 4');
    log.close();
  });
  it('never replaces the file of an editor that runs', () => {
    const dir = folder();
    // The parent of this process runs as long as the test.
    full(dir, () => `${process.ppid} ${hostname()}`);
    const log = new IspfLog(dir, { now });
    log.message('NEW', '');
    expect(log.takeProblem()).toContain('all ten log files');
    for (let slot = 0; slot < 10; slot++) expect(readFileSync(join(dir, `SPFLOG${slot}.LIST`), 'utf8')).toContain(`old ${slot}`);
  });
});
