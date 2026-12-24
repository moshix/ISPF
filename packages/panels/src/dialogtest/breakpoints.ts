import { CommandError, sliceColumns, textColumns, wrapLine, type Message } from '@ispf/core';
import { DIALOG_SERVICES, showCall, type Breakpoint, type BreakpointStop, type DialogTrace, type StopAnswer } from '../../../macro/src/dialogtrace.ts';
import { note, type FormScreen, type Screen } from '../screen.ts';
import { EditRow, type EditColumn, type EditError, type EditList } from './editlist.ts';
import type { DialogTestHost } from './host.ts';
import { OPTION_LINE, OPTION_ROWS, chooseOption } from './menu.ts';
import { LiveForm, intercept, splitCommand } from './support.ts';
import { FUNCTION, MOST_FUNCTION, checkActive, definitionList, dialogTraceOf, errorAt, firstError, locate, wrong } from './traces.ts';

/**
 * Option 7.8, BREAKPOINTS: where a program under test stops, and the panel that the user gets then.
 * z/OS V2R1 ISPF User's Guide Volume II, pages 413-419.
 */

// ------------------------------------------------------------- the definitions

type Row = EditRow<undefined>;
const always = (): boolean => true;
const SERVICE: EditColumn<undefined> = { id: 'service', heading: 'SERVICE', at: 6, width: 8, key: true, input: always, upper: true, pad: '_' };
const WHEN: EditColumn<undefined> = { id: 'when', heading: 'WHEN', at: 25, width: 6, key: true, input: always, upper: true, pad: '_' };
const USUAL: readonly EditColumn<undefined>[] = [
  SERVICE, WHEN,
  { id: 'function', heading: 'FUNCTION', at: 42, width: 8, input: always, upper: true, most: MOST_FUNCTION, pad: '_' },
  { id: 'active', heading: 'ACTIVE', at: 61, width: 6, input: always, upper: true, most: 3, pad: '_' },
  { id: 'mark', heading: '', at: 73, width: 6, show: (row) => (row.get('qualification').trim() ? '*QUAL*' : ''), fg: 'white' },
];
const QUALIFIED: readonly EditColumn<undefined>[] = [
  SERVICE, WHEN,
  { id: 'qualification', heading: 'QUALIFICATION PARAMETER VALUES', at: 35, width: 44, rest: true, input: always, most: 1000, pad: '_' },
];

/** WHEN as it is stored; undefined when it is wrong. */
function readWhen(text: string): Breakpoint['when'] | undefined {
  switch (text) {
    case '': return 'BOTH';
    case 'B': case 'BEFORE': return 'BEFORE';
    case 'A': case 'AFTER': return 'AFTER';
  }
  const code = /^R(\d{1,4})$/.exec(text)?.[1];
  return code === undefined ? undefined : Number(code);
}
const showWhen = (when: Breakpoint['when']): string => (when === 'BOTH' ? '' : typeof when === 'number' ? `R${when}` : when);

function checkBreakpoint(row: Row): EditError<undefined> | undefined {
  const service = row.get('service');
  if (!service) return errorAt(row, 'service', wrong('Service name not entered', 'Type the name of a dialog service, such as DISPLAY'));
  if (!DIALOG_SERVICES.has(service)) return errorAt(row, 'service', wrong('Invalid service name', `${service} is not a dialog service`));
  const when = readWhen(row.get('when'));
  if (when === undefined) return errorAt(row, 'when', wrong('Invalid WHEN condition', 'WHEN is BEFORE, AFTER, or R with a return code, such as R8. Blank means before and after.'));
  row.set('when', showWhen(when));
  const name = row.get('function');
  if (name && !FUNCTION.test(name)) return errorAt(row, 'function', wrong('Invalid function name', `${name} cannot be the name of a program`));
  return checkActive(row);
}

/** Option 7.8. */
export async function openBreakpoints(host: DialogTestHost, rest: string): Promise<void> {
  if (rest) throw new CommandError('Invalid option', 'The breakpoints have no options');
  const trace = dialogTraceOf(host);
  /** QUAL shows the qualification in place of FUNCTION and ACTIVE. What is typed in the columns out of view stays. */
  let qualified = false;
  const command = async (verb: string, operand: string, list: EditList<undefined>): Promise<Message | undefined> => {
    if (verb.startsWith('L')) return locate(list, operand, { what: 'service name', column: 'service', most: 8 });
    if (operand) return wrong('Too many parameters', `${verb} has no operands`);
    qualified = verb === 'QUAL';
    return undefined;
  };
  host.push(definitionList(host, {
    title: 'BREAKPOINTS', columns: () => (qualified ? QUALIFIED : USUAL),
    rows: trace.breakpointList.map((b) => new EditRow(undefined, {
      service: b.service, when: showWhen(b.when), function: b.function ?? '', active: b.active ? 'YES' : 'NO', qualification: b.qualification.join(' '),
    })),
    check: (rows) => {
      const error = firstError(rows, checkBreakpoint);
      // The cursor can go only to a column that is in view.
      if (error && (error.column === 'function' || error.column === 'active')) qualified = false;
      return error;
    },
    commands: ['LOCATE', 'LOC', 'L', 'QUAL', 'RESUME', 'RES'], command,
    store: (rows) => {
      trace.breakpointList = rows.map((row): Breakpoint => ({
        service: row.get('service'), when: readWhen(row.get('when')) ?? 'BOTH', function: row.get('function') || undefined, active: row.get('active') === 'YES',
        qualification: row.get('qualification').split(/[\s,]+/).filter(Boolean),
      }));
    },
  }));
}

// ------------------------------------------------------------- a program that waits

/** What the application does for breakpoints. */
export interface BreakpointPort {
  /** The number of the logical screen of this session, for the log. */
  readonly screen: string;
  /**
   * Shows the panel that `make` gives on this screen, and gives it keys while the program waits, as for
   * a panel of ISPEXEC DISPLAY. `done` closes it with all panels above it. When the user stops the
   * program with Escape, or an outer program is cancelled, the answer is `cancel`.
   */
  hold(make: (done: (answer: StopAnswer) => void) => Screen): Promise<StopAnswer>;
}

/** Connects the breakpoints of a session with the application. To be called once, when option 7 is entered. The runner gets the result. */
export function connectBreakpoints(host: DialogTestHost, port: BreakpointPort): DialogTrace {
  const trace = dialogTraceOf(host, port.screen);
  trace.onStop = (stop) => port.hold((done) => breakpointPanel(host, stop, done));
  return trace;
}

/** Columns before the text of the call. */
const IMAGE_COL = 17;
const MOST_IMAGE = 2048;
const MOST_CODE = 99_999;

/** The menu while a program waits. Its options work with the variables, pools and tables of that program. */
export function breakpointPanel(session: DialogTestHost, { when, service, call, rc, level }: BreakpointStop, done: (answer: StopAnswer) => void): Screen {
  // Always a host of its own, because each one knows only one menu.
  const host = session.at(call.suspended?.() ?? session.environment);
  const image = showCall(call).replace(/\p{Cc}/gu, '.').slice(0, MOST_IMAGE);
  /** First column of the call in view, and how many fit in the window that was drawn last. */
  let shift = 0;
  let width = 80 - IMAGE_COL - 1;

  const go = (): void => {
    if (when === 'BEFORE') { done({ kind: 'go' }); return; }
    const code = panel.get('rc');
    // A macro can end with -1 or a very large code. One that the user has not touched is always right.
    if (code === String(rc)) { done({ kind: 'go' }); return; }
    if (!/^\d+$/.test(code) || Number(code) > MOST_CODE) { panel.fail('rc', 'Invalid return code', `The return code is a number from 0 to ${MOST_CODE}`); return; }
    done({ kind: 'go', rc: Number(code) });
  };
  const nav = intercept(host.nav, async (text) => {
    const { verb, operand } = splitCommand(text);
    switch (verb) {
      case 'G': case 'GO': go(); return true;
      case 'C': case 'CANCEL': case 'CAN': host.push(cancelQuestion(host, done)); return true;
      case 'END': case 'RETURN':
        panel.message = note(`${verb} has no effect`, 'A program waits at this breakpoint. G lets it go on, and C cancels it.', 'warning');
        return true;
      case 'LEFT': shift = Math.max(0, shift - width); return true;
      case 'RIGHT': if (shift + width < textColumns(image)) shift += width; return true;
      case 'EXPAND': host.browse(`BREAKPOINT ${when} ${service}`, wrapLine(image, 78)); return true;
    }
    if (verb === '=X' || (verb === '=' && operand.toUpperCase() === 'X')) { host.push(cancelQuestion(host, done)); return true; }
    return host.nav.command(text);
  });
  const panel: LiveForm = new LiveForm({
    title: `BREAKPOINT PRIMARY OPTION MENU - ${when} ${service}${level > 1 ? ` (level ${level})` : ''}`, topic: 'DTEST',
    pad: () => host.pad(), values: { rc: String(rc ?? 0) }, lengths: { rc: 5 },
    rows: (cols) => {
      width = Math.max(8, cols - IMAGE_COL - 1);
      return [
        OPTION_LINE,
        ...OPTION_ROWS,
        { option: 'G', name: 'GO', text: 'Continue execution from breakpoint' },
        { option: 'C', name: 'CANCEL', text: 'Cancel dialog test' },
        '',
        ' CURRENT STATUS:',
        { plain: `   APPLICATION: ${call.application}   FUNCTION: ${call.program}` },
        { plain: `   BREAKPOINT : ${sliceColumns(image, shift, width).trimEnd()}` },
        ...(when === 'AFTER' ? ['   RETURN CODE ===> «rc____»'] : []),
      ];
    },
    submit: chooseOption(host, {}),
  }, nav, () => String(shift));
  // RETURN and a jump to another option from the panels above come back to this one.
  host.setHome(panel);
  return panel;
}

/** Cancelling cannot be undone, so it asks once, also when more than one program waits. */
function cancelQuestion(host: DialogTestHost, done: (answer: StopAnswer) => void): FormScreen {
  return host.form({
    title: 'CANCEL DIALOG TEST', topic: 'DTEST', focus: 'answer', lengths: { answer: 3 },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»', '',
      ' Cancel the suspended dialog and leave Dialog Test?', '',
      ' Its tables are closed without saving them, and all traces and breakpoints', ' are gone. Changes that its macros made in open files stay.', '',
      ' ANSWER ===> «answer»    (YES or NO)',
    ],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      const answer = form.get('answer').toUpperCase();
      if (answer === 'YES' || answer === 'Y') { done({ kind: 'cancel' }); return; }
      if (answer === 'NO' || answer === 'N') { host.back(); return; }
      form.fail('answer', 'Enter YES or NO', 'YES cancels the program, and NO goes back to the breakpoint');
    },
  });
}
