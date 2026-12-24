import { note } from '../screen.ts';
import type { DialogTestHost } from './host.ts';
import { isDialogName, otherApplication, yesOrNo } from './select.ts';

/** What was typed on the panel, as long as option 7 is open. */
interface Remembered { values: Readonly<Record<string, string>> }

/** Short names, because a field is as wide as its markup: lg LANG, md MODE of CMD, pm MODE of PGM, na NEWAPPL, np NEWPOOL, pl PASSLIB. */
const FIELDS = ['panel', 'opt', 'command', 'lg', 'md', 'pgm', 'parm', 'pm', 'na', 'id', 'np', 'pl'] as const;

/** 7.1: runs a REXX program or a CLIST, or shows a selection panel. */
export async function openFunctions(host: DialogTestHost): Promise<void> {
  const kept = host.keep<Remembered>('functions', () => ({ values: { na: 'NO', np: 'NO', pl: 'NO' } }));
  host.push(host.form({
    title: 'INVOKE DIALOG FUNCTION/SELECTION MENU', topic: 'DTEST', focus: 'panel', values: kept.values,
    lengths: { panel: 8, lg: 4, md: 4, pgm: 64, pm: 4, na: 3, id: 4, np: 3, pl: 3 },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ' INVOKE SELECTION MENU:',
      '    PANEL   ===> «panel_»          OPT  ===> «opt__________________________»',
      '',
      ' INVOKE COMMAND, A REXX PROGRAM OR A CLIST:',
      '    CMD     ===> «command____________________________________________________»',
      '    LANG    ===> «lg»              (blank)     MODE ===> «md»  (LINE, FSCR, blank)',
      '',
      ' INVOKE PROGRAM, A REXX PROGRAM OR A CLIST:',
      '    PGM     ===> «pgm___»          PARM ===> «parm_________________________»',
      '    MODE    ===> «pm»              (LINE, FSCR, blank)',
      '',
      ' NEWAPPL ===> «na_»                ID   ===> «id»',
      ' NEWPOOL ===> «np_»                PASSLIB ===> «pl_»',
    ],
    submit: async (form, typed) => {
      if (typed) { form.fail('cmd', 'Invalid command', `${typed} is not a command of this panel`); return; }
      kept.values = Object.fromEntries(FIELDS.map((id) => [id, form.raw(id)]));
      const [panel, command, program] = [form.get('panel'), form.get('command'), form.get('pgm')];
      const given = [panel, command, program].filter(Boolean).length;
      if (!given) { form.fail('panel', 'Enter function name', 'Enter the name of a panel, a command or a program'); return; }
      if (given > 1) { form.fail(panel ? 'panel' : 'command', 'Enter one name only', 'Enter only one of PANEL, CMD and PGM'); return; }
      if (panel && !isDialogName(panel)) { form.fail('panel', 'Invalid panel name', `"${panel}" is not a panel name of 1 to 8 characters`); return; }
      if (form.get('lg')) { form.fail('lg', 'Language invalid', 'APL and compiled REXX are not supported. Leave LANG blank for a REXX program or a CLIST.'); return; }
      for (const id of ['md', 'pm']) if (!/^(LINE|FSCR)?$/i.test(form.get(id))) { form.fail(id, 'MODE invalid', 'MODE is LINE, FSCR or blank. It makes no difference here.'); return; }
      const flags = { na: false, np: false, pl: false };
      for (const id of ['na', 'np', 'pl'] as const) {
        const answer = yesOrNo(form.get(id) || 'NO');
        if (answer === undefined) { form.fail(id, 'Invalid value', 'Enter YES or NO'); return; }
        flags[id] = answer;
      }
      if (form.get('id') && !/^ISP$/i.test(form.get('id'))) { form.fail('id', 'Application not available', otherApplication(form.get('id'))); return; }
      if (flags.pl && !flags.na) { form.fail('pl', 'Conflicting values', 'PASSLIB is possible only with NEWAPPL YES'); return; }
      const newPool = flags.na || flags.np;
      if (panel) {
        // It is seen when the user comes back from the menu.
        const { rc, short = '', long } = await host.select({ panel, ...(form.get('opt') && { option: form.get('opt') }), newPool });
        if (rc) form.fail('panel', short, long);
        else form.message = note('Panel select complete', `The selection panel ${panel.toUpperCase()} has ended`);
        return;
      }
      const { rc, short, long, message } = await host.select(command ? { command, newPool } : { program, ...(form.raw('parm').trim() && { parameters: form.raw('parm').trimEnd() }), newPool });
      // With a text the function was not started, or did not reach its end. A return code of its own is no error here, whatever it is.
      if (short) form.fail(command ? 'command' : 'pgm', short, long);
      else form.message = message ?? note(`Function rc = ${rc}`, `The function has ended with return code ${rc}`);
    },
  }));
}
