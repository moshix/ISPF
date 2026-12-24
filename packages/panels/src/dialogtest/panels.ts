import { findMessage, showMessage, variableNames } from '@ispf/macro';
import { builtInMessage } from '../builtinfiles.ts';
import { note } from '../screen.ts';
import type { DialogTestHost, ServiceResult } from './host.ts';
import { isDialogName, yesOrNo } from './select.ts';

interface Remembered { values: Readonly<Record<string, string>> }
const FIELDS = ['panel', 'msg', 'field', 'pos', 'popup', 'win'] as const;

/** 7.2: shows a panel or a message with the variables of the function that is tested. */
export async function openPanels(host: DialogTestHost): Promise<void> {
  const kept = host.keep<Remembered>('panels', () => ({ values: { win: 'NO' } }));
  host.push(host.form({
    title: 'DISPLAY PANEL', topic: 'DTEST', focus: 'panel', values: kept.values,
    lengths: { panel: 8, msg: 8, field: 8, pos: 8, popup: 8, win: 3 },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ' PANEL NAME            ===> «panel_»',
      ' MESSAGE ID            ===> «msg___»     (Optional)',
      ' CURSOR FIELD          ===> «field_»     (Optional)',
      ' CURSOR POSITION       ===> «pos___»     (Optional)',
      ' MESSAGE POP-UP FIELD  ===> «popup_»     (Optional)',
      '',
      ' DISPLAY IN WINDOW     ===> «win»        (YES or NO)',
    ],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      kept.values = Object.fromEntries(FIELDS.map((id) => [id, form.get(id)]));
      const [panel, message, field, position, popup] = ['panel', 'msg', 'field', 'pos', 'popup'].map((id) => form.get(id).toUpperCase()) as [string, string, string, string, string];
      const window = yesOrNo(form.get('win') || 'NO');
      if (!panel && !message) { form.fail('panel', 'Parameter missing', 'Enter the name of a panel or the ID of a message'); return; }
      for (const [id, name] of [['panel', panel], ['msg', message], ['field', field], ['popup', popup]] as const) {
        if (name && !isDialogName(name)) { form.fail(id, 'Invalid name', `"${name}" is not a name of 1 to 8 letters and digits`); return; }
      }
      if (position && !/^0*[1-9]\d*$/.test(position)) { form.fail('pos', 'Invalid value', 'The cursor position is a number from 1'); return; }
      if (window === undefined) { form.fail('win', 'Invalid value', 'Enter YES or NO'); return; }
      if (!panel) {
        if (!(await showAlone(host, message))) form.fail('msg', 'Message not found', `Message ${message} is not in the msgs folder of a panel folder`);
        return;
      }
      const part = (keyword: string, value: string): string => (value ? ` ${keyword}(${value})` : '');
      const call = `DISPLAY PANEL(${panel})${part('MSG', message)}${part('CURSOR', field)}${part('CSRPOS', position)}${part('MSGLOC', popup)}`;
      if (window) await host.service('ADDPOP');
      let result: ServiceResult;
      try {
        result = await host.service(call);
        // The panel comes again after Enter, with )REINIT, until the user leaves it with END.
        while (result.rc === 0) result = await host.service('DISPLAY');
      } finally {
        if (window) await host.service('REMPOP');
      }
      if (result.rc >= 12 && result.short !== undefined) host.showError(call, result);
      else form.message = note('Panel display complete', `The display of ${panel} has ended. Its variables are in option 3.`);
    },
  }));
}

/** A message without a panel, on a panel of Dialog Test: HELP shows its long text. False when it does not exist. */
async function showAlone(host: DialogTestHost, id: string): Promise<boolean> {
  const found = (await findMessage(host.panelFolders(), id)) ?? builtInMessage(id);
  if (!found) return false;
  const names = [...new Set([...variableNames(found.short), ...variableNames(found.long)])];
  const values = await host.environment.variables.read(names);
  const known = new Map(names.map((name, i) => [name, values[i]] as const));
  const { short, long, severity } = showMessage(found, (name) => known.get(name));
  const form = host.form({
    title: 'MESSAGE DISPLAY', topic: 'DTEST',
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ` MESSAGE ID:  ${id}`,
      '',
      ' The short message is in the title line. Enter HELP for the long one, and END to go back.',
    ],
    submit: async (own, command) => {
      if (command) own.fail('cmd', 'Invalid command', `${command} is not a command of this panel`);
      else own.message = { short, long, severity };
    },
  });
  form.message = { short, long, severity };
  host.push(form);
  return true;
}
