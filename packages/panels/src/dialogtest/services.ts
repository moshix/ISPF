import { note, type FormScreen } from '../screen.ts';
import type { DialogTestHost, ServiceResult } from './host.ts';
import { splitCall, yesOrNo } from './select.ts';

const SAVED = 10;
interface Remembered { line: string; readonly saved: string[] }
const savedId = (n: number): string => `s${n}`;

/** 7.6: runs any dialog service for the function that is tested. */
export async function openServices(host: DialogTestHost): Promise<void> {
  const kept = host.keep<Remembered>('services', () => ({ line: '', saved: [] }));
  const slots = Array.from({ length: SAVED }, (_, i) => i);
  const refresh = (form: FormScreen): void => slots.forEach((i) => form.set(savedId(i), kept.saved[i] ?? ''));

  const run = async (form: FormScreen, text: string, replace: boolean): Promise<void> => {
    const result = await host.service(text, { replace });
    form.message = result.message ?? note(`Service rc = ${result.rc}`, `${splitCall(text).service} has ended with return code ${result.rc}${result.long ? `: ${result.long}` : ''}`);
    if (result.conflict) host.push(askReplace(host, result, () => run(form, text, true)));
    // A program that SELECT has run can end with any return code: that is no error of the service.
    else if (result.rc >= 12 && result.short !== undefined) host.showError(text, result);
  };

  host.push(host.form({
    title: 'INVOKE DIALOG SERVICE', topic: 'DTEST', focus: 'line', wholeRows: slots.map(savedId),
    values: { line: kept.line, ...Object.fromEntries(kept.saved.map((text, i) => [savedId(i), text])) },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ' ENTER DIALOG SERVICE AND ITS PARAMETERS:',
      ' ===> «line___________________________________________________________________»',
      '',
      ' PLACE CURSOR ON CHOICE AND PRESS ENTER TO RETRIEVE COMMAND.',
      ...slots.map((i) => `  [[=>]] «${savedId(i)}:blue${'_'.repeat(62)}»`),
    ],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      // The name of the field with the cursor is the first word of `spot`.
      const at = slots.find((i) => form.spot.startsWith(`${savedId(i)} `));
      if (at !== undefined) {
        const chosen = kept.saved[at];
        refresh(form);
        // Never the call in the input line: the user has pointed at something else.
        if (chosen === undefined) { form.focus('line'); form.message = note('Nothing saved here', 'This line has no service. Press Enter to run the one in the input line.', 'warning'); return; }
        form.set('line', chosen);
        form.focus('line');
        form.message = note('Retrieved', 'Press Enter to run this service, or change it first');
        return;
      }
      const text = form.get('line');
      kept.line = text;
      if (!splitCall(text).service) { form.fail('line', 'Enter dialog service', 'Type a dialog service, such as DISPLAY PANEL(name)'); return; }
      if (splitCall(text).service === 'CONTROL') { form.fail('line', 'CONTROL not allowed', 'CONTROL would change how Dialog Test itself works, so it cannot be used here'); return; }
      if (kept.saved[0] !== text) {
        kept.saved.unshift(text);
        kept.saved.length = Math.min(kept.saved.length, SAVED);
      }
      refresh(form);
      form.focus('line');
      await run(form, text, false);
    },
  }));
}

/** TBSAVE and TBCLOSE do not replace a file that is not the one the table came from, unless the user wants it. */
function askReplace(host: DialogTestHost, { conflict, long = '' }: ServiceResult, go: () => Promise<void>): FormScreen {
  return host.form({
    title: 'CONFIRM TABLE REPLACE', topic: 'DTEST', focus: 'answer', values: { answer: 'NO' }, lengths: { answer: 3 },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ` TABLE:  ${conflict?.name ?? ''}`,
      ...(conflict?.path !== undefined ? [{ plain: ` FILE:   ${conflict.path}` }] : []),
      '',
      { plain: ` ${long}`, fg: 'blue' },
      '',
      ' REPLACE THE FILE ===> «answer»    (YES or NO)',
    ],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      const answer = yesOrNo(form.get('answer'));
      if (answer === undefined) { form.fail('answer', 'Invalid value', 'Enter YES or NO'); return; }
      host.back();
      if (answer) await go();
    },
  });
}
