import { note, type FormScreen, type FormSpec, type Screen } from '../screen.ts';
import type { FormRow } from '../formlayout.ts';
import type { DialogTestHost } from './host.ts';

/** The options that the primary menu and the menu of a breakpoint have in common. */
export const OPTION_ROWS: readonly FormRow[] = [
  { option: '1', name: 'FUNCTIONS', text: 'Invoke dialog functions/selection menus' },
  { option: '2', name: 'PANELS', text: 'Display panels' },
  { option: '3', name: 'VARIABLES', text: 'Display/set variable information' },
  { option: '4', name: 'TABLES', text: 'Display/modify table information' },
  { option: '5', name: 'LOG', text: 'Browse ISPF log' },
  { option: '6', name: 'DIALOG SERVICES', text: 'Invoke dialog services' },
  { option: '7', name: 'TRACES', text: 'Specify trace definitions' },
  { option: '8', name: 'BREAKPOINTS', text: 'Specify breakpoint definitions' },
  { option: 'T', name: 'TUTORIAL', text: 'Display information about Dialog Test' },
];
/** The option line as on all menus. */
export const OPTION_LINE = ' [[OPTION  ===>]] «cmd_______________________________________________________________»';

/**
 * Enter on a menu of Dialog Test. Without an option the menu stays as it is. `own` has the options
 * that only this menu has, such as X.
 */
export function chooseOption(host: DialogTestHost, own: Readonly<Record<string, () => Promise<void>>>): FormSpec['submit'] {
  return async (form: FormScreen, command: string) => {
    if (!command) return;
    const word = command.toUpperCase();
    const action = Object.hasOwn(own, word) ? own[word] : undefined;
    if (action) { form.set('cmd', ''); await action(); return; }
    if (await host.open(command)) { form.set('cmd', ''); return; }
    form.message = note('Invalid option', `"${command}" is not an option of this menu`, 'error');
    form.focus('cmd');
  };
}

/** The menu of option 7. */
export function dialogTestMenu(host: DialogTestHost): Screen {
  const menu = host.form({
    title: 'DIALOG TEST PRIMARY OPTION MENU', topic: 'DTEST',
    rows: [
      OPTION_LINE,
      ...OPTION_ROWS,
      { option: 'X', name: 'EXIT', text: 'Terminate dialog testing' },
      ' Enter END command to terminate dialog testing.',
    ],
    submit: chooseOption(host, { X: async () => { await host.nav.command('END'); } }),
  });
  host.setHome(menu);
  return menu;
}
