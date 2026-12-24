import { CommandError, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import type { StateStore } from '@ispf/files';
import { DEFAULT_MODEL, checkKey } from './aiclient.ts';
import { holdsKey, isAssignment, isKey, type AiStore } from './aistore.ts';
import { FormScreen, note, type Navigator, type Screen } from './screen.ts';

/** Option 0.8: the OpenAI key and the model. */
export class AiSettingsScreen implements Screen {
  readonly topic = 'AI';
  /** Built again after each change, because the text of a form is fixed. */
  private form: FormScreen;

  constructor(private readonly store: AiStore, private readonly state: StateStore, private readonly nav: Navigator,
    private readonly baseUrl: string, private readonly onChange: () => void) {
    this.form = this.build();
  }

  get heading(): string { return this.form.heading; }
  get message(): Message | undefined { return this.form.message; }
  set message(m: Message | undefined) { this.form.message = m; }
  get spot(): string { return this.form.spot; }
  nudge(rows: number, from: number): boolean { return this.form.nudge(rows, from); }
  tabFrom(at: Position, back: boolean): boolean { return this.form.tabFrom(at, back); }
  render(rows: number, cols: number): ScreenFrame { return this.form.render(rows, cols); }
  handle(event: InputEvent): Promise<void> { return this.form.handle(event); }

  /** Tells which key is in use, with no more of it than its end. */
  private keyStatus(): string {
    try {
      const key = this.store.key();
      if (!key) return 'No key is stored';
      const end = `ends in ${key.value.slice(-4)}`;
      return key.source === 'file' ? `A key is stored (${end})` : `No key is stored; OPENAI_API_KEY is used (${end})`;
    } catch (e) {
      return e instanceof CommandError ? e.short : 'The key cannot be read';
    }
  }

  private build(message?: Message): FormScreen {
    const { settings } = this.state;
    const form = new FormScreen({
      title: 'AI SETTINGS', topic: this.topic, focus: 'key', secret: ['key'], pad: () => settings.pad,
      values: { model: settings.aiModel || DEFAULT_MODEL },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' OPENAI API KEY    ===> «key_______________________________________________»',
        `                        ${this.keyStatus()}`,
        ' DELETE STORED KEY ===> «del»       (YES deletes it)',
        ' MODEL             ===> «model_____________________________________________»',
        `                        (Blank is ${DEFAULT_MODEL})`,
        '',
        { plain: ` KEY FILE:  ${this.store.keyPath}` },
        ' The key is checked with OpenAI before it is saved, and not shown while you',
        ' type. A blank field keeps the stored key.',
        '',
        ' [[The AI command of the editor sends the whole text of the file, with]]',
        ' [[unsaved changes, its name and your questions about it to OpenAI.]]',
        ' OpenAI charges your account for it. Do not use it with secret files.',
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (f, command) => {
        // Neither repeated nor left on the screen: someone could paste the key here.
        if (command) f.set('cmd', '');
        if (command) throw new CommandError('Invalid command', 'This panel has no commands. The key belongs in its own field.');
        await this.save(f);
      },
    }, this.nav);
    form.message = message;
    return form;
  }

  private async save(form: FormScreen): Promise<void> {
    const key = form.get('key');
    const answer = form.get('del').toUpperCase();
    const model = form.get('model');
    if (!/^(Y|YES|N|NO)?$/.test(answer)) return form.fail('del', 'Enter YES or leave it blank');
    const remove = answer.startsWith('Y');
    if (holdsKey(model)) {
      form.set('model', this.state.settings.aiModel || DEFAULT_MODEL);
      return form.fail('key', 'API key in the wrong field', 'The key belongs in the field OPENAI API KEY. Nothing was saved.');
    }
    if (key && !isKey(key)) {
      // The field shows only asterisks, so the next try must start with an empty one.
      form.set('key', '');
      if (isAssignment(key)) return form.fail('key', 'Enter only the key', 'Leave out the name and the = sign in front of the key');
      return form.fail('key', 'Invalid API key', 'A key is one word of at least 16 letters, digits and signs');
    }
    if (key && remove) return form.fail('del', 'Enter a key or YES, not both', 'A new key replaces the stored one, so it need not be deleted first');
    if (!/^[\w.:/-]{0,200}$/.test(model)) return form.fail('model', 'Invalid model name', `For example ${DEFAULT_MODEL}`);

    const { settings } = this.state;
    const name = model || DEFAULT_MODEL;
    let problem: CommandError | undefined;
    let accepted: boolean | undefined;
    if (key) {
      form.message = note('Checking the key...');
      this.onChange();
      ({ problem, accepted } = await checkKey(key, name, this.baseUrl));
      // The stored key may be a good one, so a wrong one does not replace it.
      if (accepted === false) form.set('key', '');
      if (accepted === false) return form.fail('key', problem?.short ?? 'OpenAI API key not valid', `Not saved: ${problem?.long}`);
    }

    const done: string[] = [];
    try {
      if (key) { this.store.saveKey(key); done.push(problem ? 'Key saved' : 'Key is valid and saved'); }
      if (remove) done.push(this.store.deleteKey() ? 'Key deleted' : 'No key was stored');
    } catch {
      form.message = note(remove ? 'Key not deleted' : 'Key not saved', `${this.store.keyPath} cannot be changed`, 'error');
      return;
    }
    // Later changes of the default reach everybody who did not choose a model.
    settings.aiModel = name === DEFAULT_MODEL ? '' : name;
    // Without a connection the key is kept, because it may well be right.
    let message = problem ? note(problem.short, `${problem.long.replace(/\.$/, '')}. The key was saved${accepted ? '' : ' but not checked'}.`, 'error') : note(done.join(', ') || 'Settings saved');
    try {
      this.state.saveSettings();
    } catch {
      message = note('Settings not saved', 'The settings folder cannot be written. The model applies until you leave.', 'warning');
    }
    this.form = this.build(message);
  }
}
