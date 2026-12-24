import { randomUUID } from 'node:crypto';
import { CommandError, Grid, keepEnd, padColumns, sliceColumns, textColumns, columnMap, fitting, wrapLine, type Color, type InputEvent, type LineChange, type Message, type Position, type ScreenFrame } from '@ispf/core';
import { askAi, cleanAnswer } from './aiclient.ts';
import { countLines, parseEdits, type AiEdit } from './aiedits.ts';
import { markChanges, markLine, type MarkedChanges, type Piece } from './aimarks.ts';
import { cutLine, reviewRows, sameScope, type Review } from './aireview.ts';
import { rangesOf, type AiScope, type AiSelection } from './aiselection.ts';
import { holdsKey, type AiConversation, type AiKey, type AiProposal, type AiTurn } from './aistore.ts';
import { TextField, drawTitle, nextField, note, type Navigator, type Screen } from './screen.ts';

export { wrapLine };

export interface AiOptions {
  /** Name of the file as the panel shows it, and the shorter one that is sent. */
  readonly name: string;
  readonly fileName: string;
  /** What a question sends of the editor as it is now, also with changes that are not saved. Fails when the picked lines are gone. */
  readonly scope: () => AiScope;
  /** The panel was opened for picked lines. */
  readonly picked: boolean;
  /** Ids of the picked lines that are not as the user last saw them, or undefined when all are. Without a selection: a set when the user still expects one. */
  readonly changed: (selection: AiSelection | undefined) => ReadonlySet<number> | undefined;
  /** The user has looked at these picked lines, or knows that the whole file is sent. */
  readonly confirm: (selection: AiSelection | undefined) => void;
  readonly conversation: AiConversation;
  readonly key: () => AiKey | undefined;
  readonly model: () => string;
  readonly baseUrl: string;
  readonly pad: () => string;
  readonly onCopy: (text: string) => Promise<void>;
  readonly onChange: () => void;
  /** Opens the panel of option 0.8 above this one. */
  readonly openSettings: () => void;
  /** False in browse: the AI then cannot propose changes. */
  readonly editable: boolean;
  /** The lines that edits change in the text as it is now. Fails when they do not fit. */
  readonly plan: (edits: readonly AiEdit[], selection: AiSelection | undefined) => LineChange[];
  readonly take: (changes: readonly LineChange[]) => void;
  /** When the user made an input, on the clock of performance.now(). */
  readonly arrival: (event: InputEvent) => number;
}

/** A screen row of the conversation, with the place in the text that it comes from. */
interface Row {
  readonly text: string;
  readonly fg: Color;
  readonly block: number;
  readonly line: number;
  /** First column and length of what is drawn in reverse: marks for what cannot be seen. */
  readonly marks?: readonly (readonly [number, number])[];
  /** What the open proposal shows there: its warning, a removed or an added line. */
  readonly part?: '!' | '-' | '+';
  /** Number of a row that must have been on the screen before Enter sends the question. */
  readonly check?: number;
}

/** A request that is under way. */
interface Call {
  readonly question: string;
  /** What has arrived so far, as it came. */
  answer: string;
  readonly started: number;
  readonly abort: AbortController;
}

/** Changes that wait for F5 or F3. */
interface Offer {
  readonly turn: AiTurn;
  readonly proposal: AiProposal;
  readonly changes: readonly LineChange[];
  /** The picked lines that were sent; undefined for the whole file. */
  readonly selection: AiSelection | undefined;
  /** The same changes as the screen shows them. */
  readonly shown: MarkedChanges;
  /**
   * Since when they are on the screen of the active part. Undefined until then.
   */
  drawn: number | undefined;
  /** The parts of the proposal of which a row was on the screen. */
  readonly seen: Set<string>;
}
/** Nobody reads a proposal faster, so an earlier key was meant for something else. */
const READING_MS = 400;
/**
 * A key that is held down comes again and again. The first time can take up to two seconds, as
 * the user of a computer can choose. So the same key is a new decision only after a longer
 * pause, or after another key. Each repeat starts the pause again.
 */
const RELEASE_MS = 2500;
/** The question about a proposal, for wide and for narrow windows. */
const OFFER_LINES = ['F5=Take into code  F3=Don\'t accept into code', 'F5=Take  F3=Don\'t accept', 'F5=Take F3=No'];

/** Commands that also work in the question field. Nobody means to ask the AI just one of these. */
const PANEL_COMMAND = /^(SETTINGS|COPY|CLEAR|HELP|END|CANCEL|CAN|RETURN|SPLIT(\s+NEW)?|SWAP(\s+(LIST|NEXT|PREV|\d+))?|(UP|DOWN)(\s+(\d+|M|MAX))?)$/i;
const MAX_QUESTION = 8000;
/** Of proposals that cannot be read, this much is shown and kept in all. */
const MAX_RAW = 20_000;
/** A narrower window has shorter labels, and its fields start further to the left. */
const NARROW = 36;
/** A lower screen shows only the fields and the conversation. */
const LOW_SCREEN = 10;

/** Nobody agrees to text of which a part is outside the window. */
const TOO_SMALL = note('Window too small', 'The window does not show everything. Make it larger to check what is sent or changed. Nothing was sent or changed yet.', 'warning');

/**
 * The AI panel of one file: its conversation and a field for the next question. The
 * request does not hold the event queue, so it goes on while the user scrolls or works
 * in another logical screen.
 */
export class AiScreen implements Screen {
  readonly topic = 'AI';
  message: Message | undefined;
  private turns: readonly AiTurn[] = [];
  private call: Call | undefined;
  /** The last error in full, shown below the conversation. */
  private problem = '';
  /** The earlier conversation was damaged. This is shown for as long as the panel is open. */
  private damaged: Message | undefined;
  /** The question that came back after an error, until another one is sent. */
  private returned = '';
  private offer: Offer | undefined;
  /** It is in the field as it came back, so the first typed character replaces it. */
  private untouched = false;
  private readonly command = new TextField();
  private readonly question = new TextField();
  private active: 'command' | 'question' = 'question';
  private insertMode = false;
  /** Earlier questions for RETRIEVE, the newest first, and the one shown last. */
  private readonly history: string[] = [];
  private shown = -1;
  private rows: readonly Row[] = [];
  private cols = 0;
  private height = 1;
  /** Rows of the last screen. */
  private screenRows = 24;
  private top = 0;
  /** Where the next render starts: at the newest question, or at the end. */
  private goTo: 'question' | 'proposal' | 'review' | 'end' | undefined = 'question';
  /** Row of the conversation where the open proposal starts. */
  private proposalRow = 0;
  /** Open while the user must look at what a question would send. Nothing is sent before Enter on it. */
  private review: Review | undefined;
  private reviewRow = 0;
  /** Screen row of the question field. */
  private questionRow = 3;
  /** Characters of the file and the conversation, to show how much a question sends. */
  private size = 0;
  /** What a question sends, as the panel shows it. Undefined when that is not possible any more. */
  private scope: AiScope | undefined;
  /** The last key, when it came, and if it can be held down since the one before. */
  private last: { readonly name: string; readonly at: number; readonly again: boolean } | undefined;
  /** This key has just cancelled or rejected something. While it is held down, it does nothing else. */
  private spent = '';
  /** Turns of this panel about its picked lines. Others could quote lines that the user did not pick. */
  private readonly own = new Set<string>();

  constructor(private readonly options: AiOptions, private readonly nav: Navigator) {
    this.reload();
  }

  get heading(): string {
    return `AI - ${keepEnd(this.options.name, 50)}`;
  }

  get running(): boolean {
    return this.call !== undefined;
  }

  /** Cancels the request. What has arrived of the answer stays. */
  stop(): void {
    this.call?.abort.abort();
  }

  /** Reads the conversation again, because the same file can be open on another screen. */
  private reload(): void {
    const { turns, warning } = this.options.conversation.load();
    this.turns = turns;
    if (warning) { this.damaged = warning; this.message = warning; }
    this.measure();
  }

  private measure(): void {
    try { this.scope = this.options.scope(); } catch { this.scope = undefined; }
    this.size = (this.scope?.text.length ?? 0) + this.turns.reduce((sum, t) => sum + t.question.length + t.answer.length + (t.proposal?.edits ?? []).reduce((n, e) => n + e.oldText.length + e.newText.length, 0), 0);
  }

  /** With picked lines, only what was said about them in this panel is sent with the next question. */
  private isSent(turn: AiTurn): boolean {
    return !this.options.picked || (turn.id !== undefined && this.own.has(turn.id));
  }

  private report(message: Message): void {
    this.message = message;
    this.problem = message.long === message.short ? '' : message.long;
    if (this.problem) this.goTo = 'end';
  }

  private fail(e: unknown): void {
    // Only our own messages are shown: the text of another error could contain anything.
    this.report(e instanceof CommandError ? note(e.short, e.long, e.rc < 8 ? 'warning' : 'error') : note('AI request failed', 'The request failed for an unexpected reason', 'error'));
  }

  // ------------------------------------------------------------- questions

  /** Puts a question into the field. The user looks at what it sends and then presses Enter. */
  async prepare(question: string): Promise<void> {
    if (holdsKey(question)) { await this.ask(question); return; }
    this.set('question', cleanAnswer(question).trim());
    this.measure();
    if (this.scope) this.startReview(this.scope);
  }

  /** Shows what a question would send. The question stays in its field until the user presses Enter. */
  private startReview(scope: AiScope): void {
    this.review = { scope, changed: (scope.selection && this.options.changed(scope.selection)) ?? new Set(), drawn: undefined, touched: false, cols: 0, rows: [], total: 0, seen: new Set(), message: undefined };
    this.goTo = 'review';
    this.askToCheck(this.review);
  }

  /** The message of a review. It is made again with each frame, because it counts the rows that are left. */
  private askToCheck(review: Review): void {
    const left = review.total - review.seen.size;
    const why = review.scope.selection ? 'The picked lines are not as you last saw them.' : 'The selection was changed or ended, so the question sends the WHOLE file.';
    review.message = this.nav.tooSmall ? TOO_SMALL : left
      ? note(`${left} more row${left === 1 ? '' : 's'} to check: F8`, `${why} ${left} row${left === 1 ? ' was' : 's were'} not on the screen yet. F8 or Enter shows the next ones, and nothing is sent before that.`, 'warning')
      : note('Check, then press Enter', `${why} The panel shows what the question sends. Nothing was sent yet.`, 'warning');
    this.message = review.message;
  }

  /** Notes which rows of a review a frame shows. The time to read starts again with each new one. */
  private noteSeen(review: Review): void {
    if (!this.nav.isTop(this) || this.nav.measuring) { review.drawn = undefined; return; }
    const before = review.seen.size;
    for (const { check } of this.rows.slice(this.top, this.top + this.height)) if (check !== undefined) review.seen.add(check);
    if (review.seen.size > before) review.drawn = undefined;
    review.drawn ??= performance.now();
  }

  /**
   * True when a question may be sent. Picked lines must be as the user last saw them. Otherwise
   * exactly this must have been on the screen before Enter was pressed, with each row that has
   * something new, and not by a key that is held down since the Enter that opened the panel.
   */
  private agreed(scope: AiScope): boolean {
    const { review, last } = this;
    if (!review && !this.options.changed(scope.selection)) return true;
    if (!review || !sameScope(review.scope, scope)) { this.startReview(scope); return false; }
    const since = review.drawn === undefined || !last ? -1 : last.at - review.drawn;
    if (since < 0) { this.askToCheck(review); return false; }
    const next = this.rows.findIndex(({ check }) => check !== undefined && !review.seen.has(check));
    if (next >= 0) {
      // As with F5: nobody agrees to text that was never on the screen.
      this.goTo = undefined;
      this.top = next;
      review.drawn = undefined;
      this.askToCheck(review);
      return false;
    }
    if (last?.again || since < READING_MS || (!review.touched && since < RELEASE_MS)) {
      this.message = note('Check, wait, then press Enter', 'Enter was pressed only a moment ago. Wait 3 seconds, or press Tab first. Then Enter sends what the panel shows.', 'warning');
      return false;
    }
    this.review = undefined;
    this.options.confirm(scope.selection);
    return true;
  }

  /** Sends what the user typed. The answer arrives later; the returned promise does not wait for it. */
  async ask(typed: string): Promise<void> {
    const question = cleanAnswer(typed).trim();
    if (!question) return;
    // These are for the panel, also when they are typed into the wrong field.
    if (/^=[\w.]+$/.test(question)) { await this.nav.command(question); return; }
    if (PANEL_COMMAND.test(question)) {
      // For example SETTINGS after an error: the question is still there when the user comes back.
      this.giveBack(this.returned);
      await this.run(question);
      return;
    }
    if (holdsKey(question)) { this.refuseKey('question'); return; }
    this.set('question', question);
    if (this.call) { this.message = note('Wait for the answer', 'Esc or F3 cancels the request', 'warning'); return; }
    this.message = this.damaged;
    this.problem = '';
    let key: AiKey | undefined;
    let scope: AiScope;
    try {
      key = this.options.key();
      if (!key) throw new CommandError('No OpenAI API key', 'Enter SETTINGS here, or =0.8 on any panel, to store your OpenAI API key. Nothing was sent.');
      this.reload();
      scope = this.options.scope();
      this.scope = scope;
    } catch (e) {
      this.fail(e);
      this.giveBack(question);
      return;
    }
    if (!this.agreed(scope)) return;
    this.set('question', '');
    this.returned = '';
    this.active = 'question';
    if (this.history[0] !== question) this.history.unshift(question);
    this.history.length = Math.min(this.history.length, 50);
    this.shown = -1;
    void this.send(question, key.value, scope);
  }

  private async send(question: string, key: string, { text, selection }: AiScope): Promise<void> {
    const { options } = this;
    const call: Call = { question, answer: '', started: Date.now(), abort: new AbortController() };
    this.call = call;
    this.goTo = 'question';
    // The panel shows the seconds, so that the user sees that it is alive.
    const clock = setInterval(options.onChange, 1000);
    clock.unref();
    let incomplete: string | undefined;
    let calls: readonly string[] = [];
    let failure: unknown;
    try {
      ({ note: incomplete, calls } = await askAi({
        key, question, model: options.model(), baseUrl: options.baseUrl, fileName: options.fileName, turns: this.turns.filter((t) => this.isSent(t)),
        text, picked: selection !== undefined,
        signal: call.abort.signal,
        onText: (piece) => { call.answer += piece; options.onChange(); },
        editable: options.editable,
      }));
    } catch (e) {
      failure = e;
      incomplete = e instanceof CommandError ? e.short : 'Request failed';
    }
    clearInterval(clock);
    this.call = undefined;
    const answer = cleanAnswer(call.answer).trimEnd();
    let raw: string | undefined;
    let proposal: AiProposal | undefined;
    let changes: readonly LineChange[] | undefined;
    if (calls.length) {
      const edits = calls.length === 1 ? parseEdits(calls[0] ?? '') : undefined;
      if (edits) ({ proposal, changes } = this.examine({ ...edits, summary: cleanAnswer(edits.summary).replace(/\s+/g, ' ').trim() }, incomplete, selection));
      else {
        // Nothing is lost: the user can still read what came.
        const all = calls.join('\n\n');
        raw = cleanAnswer(all.slice(0, MAX_RAW)) + (all.length > MAX_RAW ? `\n(${all.length - MAX_RAW} more characters)` : '');
        incomplete = 'The AI sent a proposal in a wrong form. It cannot be taken into the code.';
      }
    }
    if (answer.trim() || proposal || raw !== undefined) {
      const turn: AiTurn = { question, answer, ...(incomplete ? { note: incomplete } : {}), ...(raw === undefined ? {} : { raw }), ...(proposal || selection ? { id: randomUUID() } : {}), ...(proposal ? { proposal } : {}), ...(selection ? { picked: rangesOf(selection) } : {}) };
      if (selection && turn.id) this.own.add(turn.id);
      this.turns = [...this.turns, turn];
      if (proposal && changes) this.offer = { turn, proposal, changes, selection, shown: markChanges(changes), drawn: undefined, seen: new Set() };
      try {
        options.conversation.add(turn);
      } catch (e) {
        failure ??= e;
      }
      if (!failure) this.message = incomplete ? note(raw === undefined ? 'Answer incomplete' : 'Proposal cannot be taken', incomplete, 'warning') : proposal?.problem ? note('Proposal cannot be taken', proposal.problem, 'warning') : this.damaged;
    } else {
      failure ??= new CommandError('No answer', incomplete ?? 'OpenAI sent an empty answer');
      // Nothing is lost: the question can be sent again, unless the next one is already typed.
      if (!this.question.value.trim()) this.giveBack(question);
    }
    if (failure) {
      const reading = answer.trim() !== '';
      this.fail(failure);
      // Someone who reads the first part of the answer keeps the place.
      if (reading) this.goTo = undefined;
    }
    if (this.offer) this.goTo = 'proposal';
    this.measure();
    options.onChange();
  }

  /** Finds out whether the proposed edits can be taken, and which lines they change. */
  private examine(edits: Pick<AiProposal, 'summary' | 'edits'>, incomplete: string | undefined, selection: AiSelection | undefined): { proposal: AiProposal; changes?: readonly LineChange[] } {
    const proposal = { ...edits, taken: false };
    if (incomplete) return { proposal: { ...proposal, problem: 'The answer did not end completely.' } };
    if (!this.options.editable) return { proposal: { ...proposal, problem: 'The file is open for browsing.' } };
    try {
      return { proposal, changes: this.options.plan(edits.edits, selection) };
    } catch (e) {
      return { proposal: { ...proposal, problem: e instanceof CommandError ? e.long : 'The edits could not be checked.' } };
    }
  }

  /** Notes what became of the proposal, so that the AI knows it with the next question. */
  private settle({ turn, proposal }: Offer, result: Partial<AiProposal>): void {
    const settled: AiTurn = { ...turn, proposal: { ...proposal, ...result } };
    this.offer = undefined;
    this.turns = this.turns.map((t) => (t === turn ? settled : t));
    this.options.conversation.replace(settled);
  }

  /** F5: all of the proposal goes into the text, or nothing of it. */
  private accept(offer: Offer): void {
    const { options } = this;
    let changes: LineChange[];
    try {
      // Another screen can have changed the file since the proposal was shown.
      changes = options.plan(offer.proposal.edits, offer.selection);
    } catch (e) {
      this.fail(e);
      try { this.settle(offer, { problem: e instanceof CommandError ? e.long : 'The edits no longer fit.' }); } catch (x) { this.fail(x); }
      return;
    }
    const lines = (c: readonly LineChange[]): string => JSON.stringify(c.map(({ start, removed, added }) => [start, removed, added]));
    if (lines(changes) !== lines(offer.changes)) {
      // It still fits, but these are not the lines that the user agreed to, or they are at another place.
      this.offer = { ...offer, changes, shown: markChanges(changes), drawn: undefined, seen: new Set() };
      this.goTo = 'proposal';
      this.message = note('File changed: look again', 'The file was changed meanwhile. The proposal now shows the new lines; F5 takes it.', 'warning');
      return;
    }
    options.take(changes);
    let failure: unknown;
    try { this.settle(offer, { taken: true }); } catch (e) { failure = e; }
    // The text is changed in any case; a conversation that cannot be written is told in the editor.
    this.nav.back(failure instanceof CommandError ? note('Changed; conversation not saved', failure.long, 'warning') : undefined);
  }

  /** Notes the key. True when it is the same as the one before and can be held down since then, which no time limit for the first one can tell. */
  private repeated(event: InputEvent): boolean {
    // The mouse says nothing about the keys, so a key can be down all the time while it moves.
    if (event.type !== 'function' && event.type !== 'key' && event.type !== 'text' && event.type !== 'paste') return false;
    const name = event.type === 'function' ? `F${event.number}` : event.type === 'key' ? event.key : event.type;
    const at = this.options.arrival(event);
    const again = this.last?.name === name && at - this.last.at < RELEASE_MS;
    this.last = { name, at, again };
    if (this.review?.drawn !== undefined && at >= this.review.drawn && name !== 'Enter') this.review.touched = true;
    return again;
  }

  /** The first row that must be on the screen before F5 counts: the warning, then an added line, or a removed one when nothing is added. */
  private unseenRow({ seen }: Offer): number {
    const has = (part: string): boolean => this.rows.some((r) => r.part === part);
    const missing = (has('!') && !seen.has('!') && '!') || (has('+') ? !seen.has('+') && '+' : !seen.has('-') && '-');
    return missing ? this.rows.findIndex((r) => r.part === missing) : -1;
  }

  private async decide(offer: Offer, event: InputEvent, again: boolean): Promise<void> {
    const at = this.options.arrival(event);
    // Input from before the proposal was on the screen was meant for something else.
    if (this.nav.tooSmall) this.message = TOO_SMALL;
    if (offer.drawn === undefined || at < offer.drawn) return;
    const take = event.type === 'function' && event.number === 5;
    const reject = (event.type === 'function' && event.number === 3) || (event.type === 'key' && event.key === 'Escape');
    if ((take || reject) && (again || at - offer.drawn < READING_MS)) {
      // For example an Esc that should still cancel the request, or a key that is held down.
      this.message = note(`Wait, then press ${take ? 'F5' : event.type === 'key' ? 'Esc' : 'F3'} again`, `Release the key. After 3 seconds, or after F8, it ${take ? 'takes' : 'rejects'} the proposal.`, 'warning');
      return;
    }
    if (event.type !== 'mouse') this.message = undefined;
    if (event.type === 'wheel') { this.scroll(event.lines); return; }
    const unseen = take ? this.unseenRow(offer) : -1;
    if (unseen >= 0) {
      // Nobody agrees to lines or a warning that were never on the screen.
      this.goTo = undefined;
      // With as many removed lines above an added one as fit.
      const start = this.rows.findIndex((r) => r.part === '-' || r.part === '+');
      this.top = unseen > start ? Math.max(start, unseen - this.height + 1) : unseen;
      offer.drawn = undefined;
      this.message = note('Look, then press F5 again', 'This part of the proposal was not on the screen yet. F7 and F8 scroll.', 'warning');
      return;
    }
    if (take) { this.accept(offer); return; }
    if (reject) {
      this.message = note('Not taken into the code', 'The file was not changed');
      this.spent = this.last?.name ?? '';
      try { this.settle(offer, { taken: false }); } catch (e) { this.fail(e); }
      return;
    }
    const page = Math.max(1, this.height - 1);
    const command = event.type === 'function' ? this.nav.keyCommand(event.number) : '';
    if (command.startsWith('UP') || (event.type === 'key' && event.key === 'PageUp')) this.scroll(-page);
    else if (command.startsWith('DOWN') || (event.type === 'key' && event.key === 'PageDown')) this.scroll(page);
    else if (event.type === 'key' && (event.key === 'Up' || event.key === 'Down')) this.scroll(event.key === 'Up' ? -1 : 1);
    // Everything else waits for the decision, such as HELP, SWAP and a typed =X.
    else if (event.type !== 'mouse') this.message = note('First press F5 or F3', 'A proposal is open: F5 takes it, F3 or Esc rejects it, F7 and F8 scroll. Other keys work after that.', 'warning');
  }

  /** A key that was typed here is neither sent nor shown again. */
  private refuseKey(id: 'command' | 'question'): void {
    this.set(id, '');
    this.returned = '';
    this.report(note('API key in the wrong place', 'Nothing was sent or stored. The key belongs on the panel of option 0.8: enter SETTINGS here.', 'error'));
  }

  private clear(): void {
    if (this.call) { this.message = note('Wait for the answer', 'Cancel the request with Esc or F3 first', 'warning'); return; }
    this.options.conversation.clear();
    this.turns = [];
    this.problem = '';
    this.damaged = undefined;
    this.top = 0;
    this.goTo = undefined;
    this.measure();
    this.message = note('Conversation deleted');
  }

  /** A command of the command line or of a function key. */
  private async run(text: string): Promise<void> {
    const [verb = '', operand = ''] = text.trim().split(/\s+/);
    const page = /^\d+$/.test(operand) ? Number(operand) : /^M/i.test(operand) ? Infinity : Math.max(1, this.height - 1);
    switch (verb.toUpperCase()) {
      case '': return;
      case 'UP': this.scroll(-page); return;
      case 'DOWN': this.scroll(page); return;
      case 'CLEAR': this.clear(); return;
      case 'SETTINGS': this.options.openSettings(); return;
      case 'COPY': {
        const last = this.turns.at(-1);
        if (!last) { this.message = note('Nothing to copy', 'There is no answer yet', 'warning'); return; }
        // The clipboard can end up in a terminal, where control characters of a refused proposal would act.
        const parts = [last.answer, (last.proposal?.edits ?? []).map((e) => e.newText).filter(Boolean).join('\n'), last.raw ?? ''];
        const copy = parts.map(cleanAnswer).filter((t) => t.trim()).join('\n\n');
        if (!copy) { this.message = note('Nothing to copy', 'The last answer has no text', 'warning'); return; }
        await this.options.onCopy(copy);
        this.message = note('Answer copied', 'The last answer is on the clipboard');
        return;
      }
      case 'RETRIEVE': {
        // Questions of earlier sessions follow those of this one.
        const all = [...new Set([...this.history, ...this.turns.map((t) => t.question).reverse()])];
        if (!all.length) return;
        this.shown = (this.shown + 1) % all.length;
        this.set('question', all[this.shown] ?? '');
        this.active = 'question';
        return;
      }
      // The first F3 cancels the request, the next one leaves.
      case 'END': case 'CANCEL': case 'CAN': if (this.call) { this.stop(); this.spent = /^F\d/.test(this.last?.name ?? '') ? this.last?.name ?? '' : ''; return; }
    }
    if (holdsKey(text)) { this.refuseKey('command'); return; }
    if (!(await this.nav.command(text))) {
      this.set('command', text);
      this.message = note('Invalid command', 'Commands: CLEAR, COPY, SETTINGS, UP, DOWN and END. Type a question in the field below.', 'error');
    }
  }

  // ----------------------------------------------------------------- input

  private set(id: 'command' | 'question', value: string): void {
    this[id].value = value;
    this[id].cursor = value.length;
    if (id === 'question') this.untouched = false;
  }

  private giveBack(question: string): void {
    this.set('question', question);
    this.returned = question;
    this.untouched = question !== '';
  }

  private scroll(amount: number): void {
    this.goTo = undefined;
    this.top = Math.max(0, Math.min(this.lastTop, this.top + amount));
  }

  /** The end of the text, or the newest question on the first row when it is further down. */
  private get lastTop(): number {
    return Math.max(0, this.rows.length - this.height, this.newest, this.offer ? this.proposalRow : 0, this.review ? this.reviewRow : 0);
  }

  /** Row of the newest question. */
  private get newest(): number {
    const block = this.turns.length - (this.call ? 0 : 1);
    return Math.max(0, this.rows.findIndex((r) => r.block === block));
  }

  get ownsKeys(): boolean {
    return this.offer !== undefined;
  }

  /** While a proposal waits for an answer, every key belongs to it. */
  get spot(): string | undefined {
    return this.offer ? undefined : `${this.active} ${this[this.active].cursor} ${this.top}`;
  }

  /** Tab changes between the two fields, so it starts at the other one. The key itself also counts for `repeated`. */
  tabFrom(at: Position, back: boolean): boolean {
    const fields = (['command', 'question'] as const).map((name) => ({ name, row: name === 'command' ? 1 : this.questionRow, col: this.place(this[name]).col }));
    this.active = nextField(fields, at, back)?.name === 'command' ? 'question' : 'command';
    return false;
  }

  nudge(rows: number, from: number): boolean {
    const before = this.top;
    const first = this.screenRows - this.height;
    if (from === (rows < 0 ? first : this.screenRows - 1)) this.scroll(rows);
    return this.top !== before;
  }

  async handle(event: InputEvent): Promise<void> {
    const again = this.repeated(event);
    if (this.offer) { await this.decide(this.offer, event, again); return; }
    // A long press of F3 must not go on to leave the panel, the editor and the application.
    if (again && this.spent === this.last?.name) {
      this.message = note(`Wait, then press ${this.spent} again`, 'It was pressed only a moment ago. Release the key for 3 seconds, or press Tab first.', 'warning');
      return;
    }
    if (event.type !== 'wheel' && event.type !== 'mouse') this.spent = '';
    const field = this[this.active];
    switch (event.type) {
      case 'text': case 'paste': {
        // The returned question is still untouched, so this is a new one and not a part of it.
        if (this.active === 'question' && this.untouched) this.set('question', '');
        const before = field.value;
        field.insert(event.text, this.insertMode, MAX_QUESTION);
        // The field refuses text that is too long. The user must know that.
        if (field.value === before && field.cursor + event.text.length > MAX_QUESTION) this.message = note('Question too long', `A question can have ${MAX_QUESTION} characters. The text was not added.`, 'error');
        return;
      }
      case 'wheel': this.scroll(event.lines); return;
      case 'mouse': {
        if (event.action !== 'down' || (event.at.row !== 1 && event.at.row !== this.questionRow)) return;
        this.active = event.at.row === 1 ? 'command' : 'question';
        if (this.active === 'question') this.untouched = false;
        const target = this[this.active];
        const { col, width } = this.place(target);
        const shift = target.offset(width, true);
        target.cursor = Math.min(target.value.length, columnMap(target.value).toIndex(Math.max(0, event.at.col - col + shift)));
        return;
      }
      case 'function': await this.run(this.nav.keyCommand(event.number)); return;
      case 'key':
        switch (event.key) {
          case 'Enter': await this.enter(); return;
          case 'Escape': this.stop(); return;
          case 'PageUp': await this.run('UP'); return;
          case 'PageDown': await this.run('DOWN'); return;
          case 'Insert': this.insertMode = !this.insertMode; return;
          case 'Tab': case 'BackTab': this.active = this.active === 'command' ? 'question' : 'command'; return;
          default:
            if (this.active === 'question') this.untouched = false;
            field.key(event.key);
        }
    }
  }

  private async enter(): Promise<void> {
    this.message = undefined;
    this.measure();
    const command = this.command.value.trim();
    if (!command) { await this.ask(this.question.value); return; }
    this.set('command', '');
    this.active = 'question';
    await this.run(command);
  }

  // ---------------------------------------------------------------- screen

  private get fieldCol(): number {
    return this.cols < NARROW ? 10 : 14;
  }

  /** Where a field starts, and its columns. */
  private place(field: TextField): { col: number; width: number } {
    return field === this.command ? this.commandLine : { col: this.fieldCol, width: this.fieldWidth };
  }

  private get fieldWidth(): number {
    return Math.max(1, this.cols - this.fieldCol - 1);
  }

  /**
   * The command line. A low screen has no other row for what a question sends, and the user must
   * see that at every size, also next to a message in the title. So it stands at the end of this
   * row, or in place of the label when that leaves too little for the command.
   */
  private get commandLine(): { col: number; width: number; sends: string; sendsCol: number } {
    if (this.questionRow !== 2) return { col: this.fieldCol, width: this.fieldWidth, sends: '', sendsCol: 0 };
    // The bare number is only for a window that has no room for the word.
    const beside = this.sends.slice(0, -1).find((text) => this.fieldWidth - textColumns(text) - 2 >= 10);
    const sends = beside ?? fitting(this.sends, this.cols - 4);
    const length = textColumns(sends);
    if (beside) return { col: this.fieldCol, width: this.fieldWidth - length - 2, sends, sendsCol: this.cols - length - 1 };
    return { col: length + 2, width: Math.max(1, this.cols - length - 3), sends, sendsCol: 1 };
  }

  /** What a question sends, the longest text first. */
  private get sends(): string[] {
    const label = !this.scope ? 'NOTHING: SELECTION IS GONE' : this.scope.label?.toUpperCase() ?? `${Math.ceil(this.size / 1000)} K CHARACTERS`;
    const short = label.replace('PICKED ', '').replace('CHARACTERS', 'CHARS').replace(/:.*/, '');
    const brief = short.replace(/ LINES?,/, ',');
    // The number must not be cut: it is the last thing that goes.
    const total = brief.replace(/,.*/, '');
    return [label, short, brief, total, total.replace(/ (LINES?|CHARS)$/, '')].map((text) => `SENDS ${text}`);
  }

  /** The whole conversation in rows of the current width. */
  private layout(): Row[] {
    const rows: Row[] = [];
    const add = (block: number, text: string, first: string, fg: Color): void => {
      const next = ' '.repeat(first.length);
      text.replace(/\t/g, '    ').split('\n').forEach((line, i) => {
        wrapLine(line, Math.max(1, this.cols - first.length - 1)).forEach((part, j) => {
          rows.push({ text: (i || j ? next : first) + part, fg, block, line: rows.length && rows.at(-1)?.block === block ? (rows.at(-1)?.line ?? 0) + (j ? 0 : 1) : 0 });
        });
      });
    };
    let unsent = 0;
    this.turns.forEach((t, block) => {
      add(block, t.question, ' ===> ', 'white');
      if (t.picked) add(block, `(about ${t.picked})`, '      ', 'blue');
      add(block, t.answer, ' ', 'green');
      if (t.note) add(block, `*** ${t.note}`, ' ', 'yellow');
      if (t.raw !== undefined) add(block, t.raw, '     ', 'yellow');
      if (t.proposal) this.layoutProposal(t.proposal, block, rows, add);
      // Once below each run of such turns. Another editor can add some between those of this panel, which are sent.
      const next = this.turns[block + 1];
      unsent = this.isSent(t) ? 0 : unsent + 1;
      if (unsent && (!next || this.isSent(next))) {
        const which = unsent > block ? 'conversation above is' : unsent === 1 ? 'last question above, with its answer, is' : `last ${unsent} questions above, with their answers, are`;
        add(block, `*** The ${which} not sent: text of lines that are not picked can be there.`, ' ', 'yellow');
      }
      add(block, '', ' ', 'blue');
    });
    const last = this.turns.length;
    if (this.call) {
      add(last, this.call.question, ' ===> ', 'white');
      if (this.call.answer) add(last, cleanAnswer(this.call.answer), ' ', 'green');
    }
    if (this.damaged) add(last + 1, `*** ${this.damaged.long}`, ' ', 'yellow');
    if (this.problem) add(last + 1, `*** ${this.problem}`, ' ', 'yellow');
    if (this.review) this.layoutReview(this.review, last + 2, rows, add);
    if (!rows.length) add(0, `Type a question about this file and press Enter. Each question sends ${this.options.picked ? 'the picked lines, with hidden ones, the name of the file and this conversation about them to OpenAI, and no other lines. To ask about the whole file, go back with F3 and enter RESET and AI.' : 'the whole text of the file, with unsaved changes, and this conversation to OpenAI.'} ${this.options.editable ? 'When you ask for a change, the AI proposes one, and nothing changes in the file before you take it with F5.' : 'The file is open for browsing, so the AI cannot change it.'}\n\nCommands: CLEAR forgets the conversation, COPY copies the last answer, SETTINGS has the API key and the model. They work in both fields.`, ' ', 'blue');
    return rows;
  }

  /**
   * What would be sent: the picked lines, complete where they are new or changed and one row for
   * each other one. Of the whole file only the number of lines, because the user has the file.
   */
  private layoutReview(review: Review, block: number, rows: Row[], add: (block: number, text: string, first: string, fg: Color) => void): void {
    const { scope: { selection, text }, changed } = review;
    this.reviewRow = rows.length;
    // The rows are made once for each width: there can be thousands, and each key draws a frame.
    if (review.cols !== this.cols) {
      review.cols = this.cols;
      review.rows = selection ? reviewRows(selection, changed, this.cols) : [];
      // The text is in other rows now.
      review.seen.clear();
      review.drawn = undefined;
    }
    add(block, selection
      ? `*** THESE LINES WILL BE SENT${changed.size ? `. ${changed.size} WITH * ${changed.size === 1 ? 'IS' : 'ARE'} NEW OR CHANGED` : ''}`
      : `*** THE WHOLE FILE WILL BE SENT: ${text.split('\n').length} LINES. NO LINES ARE PICKED`, ' ', 'yellow');
    let check = 0;
    for (let i = this.reviewRow; i < rows.length; i++) rows[i] = { ...rows[i]!, check: check++ };
    for (const { text: row, changed: other, first, marks } of review.rows) {
      rows.push({ text: row, fg: other ? 'white' : 'turquoise', block, line: (rows.at(-1)?.line ?? 0) + (first ? 1 : 0), marks, ...(other ? { check: check++ } : {}) });
    }
    review.total = check;
  }

  /** The removed and added lines. Only an open proposal has line numbers, because the file changes later. */
  private layoutProposal(proposal: AiProposal, block: number, rows: Row[], add: (block: number, text: string, first: string, fg: Color) => void): void {
    const offer = this.offer?.proposal === proposal ? this.offer : undefined;
    if (offer) this.proposalRow = rows.length;
    const { summary, edits, taken, problem } = proposal;
    const count = countLines(offer?.changes ?? []);
    // The numbers come first: a low screen shows only this row.
    const state = offer ? `PROPOSED CHANGES (${count.changed} changed, ${count.inserted} inserted, ${count.deleted} deleted)` : taken ? 'CHANGES TAKEN INTO THE CODE' : 'CHANGES NOT TAKEN INTO THE CODE';
    add(block, `*** ${state}${summary && `: ${summary}`}`, ' ', offer ? 'white' : 'yellow');
    if (problem) add(block, problem, '     ', 'yellow');
    if (offer?.shown.hidden.length) {
      const { hidden } = offer.shown;
      const at = rows.length;
      // The codes come first: a low screen may show only the first row.
      add(block, `*** Look closely: ${hidden.slice(0, 5).join(', ')}${hidden.length > 5 ? ` and ${hidden.length - 5} more` : ''} in the new lines. Such characters are invisible or look like others, so their codes are shown.`, ' ', 'yellow');
      const first = rows[at];
      if (first) rows[at] = { ...first, part: '!' };
    }
    const line = (n: number | undefined, sign: '-' | '+', pieces: readonly Piece[]): void => {
      const first = ` ${n === undefined ? '      ' : String(n).padStart(6, '0')} ${sign} `;
      cutLine(pieces, Math.max(1, this.cols - first.length - 1)).forEach((part, i) => {
        rows.push({ text: (i ? ' '.repeat(first.length) : first) + part.text, fg: sign === '-' ? 'red' : 'turquoise', block, line: (rows.at(-1)?.line ?? 0) + (i ? 0 : 1), marks: part.marks.map(([col, length]) => [first.length + col, length]), ...(offer ? { part: sign } : {}) });
      });
    };
    if (!offer) {
      for (const e of edits) {
        for (const [text, sign] of [[e.oldText, '-'], [e.newText, '+']] as const) if (text) for (const l of text.replace(/\n$/, '').split('\n')) line(undefined, sign, markLine(l));
      }
      return;
    }
    let moved = 0;
    for (const c of offer.shown.changes) {
      c.removed.forEach((t, i) => line(c.start + i + 1, '-', t));
      // Added lines have the numbers that they get in the changed file.
      c.added.forEach((t, i) => line(c.start + moved + i + 1, '+', t));
      moved += c.added.length - c.removed.length;
      add(block, '', ' ', 'blue');
    }
  }

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    const low = rows < LOW_SCREEN;
    this.questionRow = low ? 2 : 3;
    const first = low ? 3 : 5;
    // A new width breaks the text at other places; the first visible line stays the same.
    const at = cols === this.cols ? undefined : this.rows[this.top];
    this.cols = cols;
    this.height = Math.max(1, rows - first);
    this.screenRows = first + this.height;
    this.rows = this.layout();
    if (at) this.top = Math.max(0, this.rows.findIndex((r) => r.block === at.block && r.line === at.line));
    if (this.goTo === 'question') this.top = this.newest;
    // With the question and the answer above it, when all of that fits.
    if (this.goTo === 'proposal') this.top = this.rows.length - this.newest <= this.height ? this.newest : this.proposalRow;
    if (this.goTo === 'review') this.top = this.reviewRow;
    if (this.goTo === 'end') this.top = Math.max(0, this.rows.length - this.height);
    this.goTo = undefined;
    this.top = Math.min(this.top, this.lastTop);
    if (this.review) {
      const asks = this.message !== undefined && this.message === this.review.message;
      this.noteSeen(this.review);
      if (asks) this.askToCheck(this.review);
    }

    const { call, options } = this;
    const waiting = call ? `WAITING FOR OPENAI ${Math.floor((Date.now() - call.started) / 1000)} S - ESC CANCELS` : '';
    drawTitle(g, this.heading, this.message ?? (low && waiting ? note(waiting.replace(' FOR OPENAI', '')) : undefined));
    const draw = (row: number, label: string, field: TextField, active: boolean, width = this.fieldWidth, col = this.fieldCol): void => {
      g.put(row, 1, label, { fg: 'white' });
      const shift = field.offset(width, active);
      g.put(row, col, sliceColumns(field.value, shift, width, options.pad()), { fg: 'red', input: true, underline: true });
    };
    const narrow = cols < NARROW;
    const line = this.commandLine;
    draw(1, line.sendsCol === 1 ? '' : narrow ? 'CMD ===>' : 'COMMAND ===>', this.command, this.active === 'command', line.width, line.col);
    g.put(1, line.sendsCol, line.sends, { fg: 'blue' });
    if (this.offer) {
      // No field is open for typing now. From here on the user can know the question.
      g.put(this.questionRow, 1, fitting(OFFER_LINES, cols - (narrow ? 5 : 12)), { fg: 'yellow', reverse: true });
      // In the part that is not active nobody can answer yet, so the time starts again after a change of the part.
      if (this.nav.isTop(this) && !this.nav.measuring) {
        this.offer.drawn ??= performance.now();
        for (const { part } of this.rows.slice(this.top, this.top + this.height)) if (part) this.offer.seen.add(part);
      } else this.offer.drawn = undefined;
    }
    if (!this.offer) draw(this.questionRow, narrow ? 'ASK ===>' : 'ASK AI  ===>', this.question, this.active === 'question');
    const more = `${narrow ? '' : 'MORE: '}${this.top ? '-' : ' '}${this.top + this.height < this.rows.length ? '+' : ' '}`;
    // A low screen has no row for this, but a user who decides must know that there is more.
    const isMore = /[-+]/.test(more);
    const moreCol = cols - (narrow ? 3 : 10);
    if (this.offer && isMore) g.put(this.questionRow, moreCol, more, { fg: 'white' });
    if (!low) {
      const model = `MODEL ${options.model()}   `;
      // What is sent is always visible. The name of the model has to go when a window is too narrow for both.
      const own = fitting(this.sends, cols - 2);
      const sends = (cols - textColumns(model + own) - 11 < 8 ? '' : model) + own;
      const room = cols - textColumns(sends) - 11;
      const file = room >= 8 ? `FILE ${padColumns(keepEnd(options.name, room), room)}  ` : '';
      g.put(2, 1, file + sends, { fg: 'blue' });
      const space = isMore && !this.offer ? moreCol - 2 : cols - 2;
      if (waiting) g.put(4, 1, fitting([`*** ${waiting}`, waiting.replace(' FOR OPENAI', ''), 'ESC CANCELS'], space), { fg: 'yellow' });
      else if (!this.turns.every((t) => this.isSent(t))) g.put(4, 1, fitting([this.own.size ? 'PART OF THE CONVERSATION IS NOT SENT' : 'EARLIER CONVERSATION IS NOT SENT', this.own.size ? 'PART IS NOT SENT' : 'EARLIER NOT SENT'], space), { fg: 'yellow' });
      if (isMore && !this.offer) g.put(4, moreCol, more, { fg: 'white' });
    }
    for (let i = 0; i < this.height; i++) {
      const row = this.rows[this.top + i];
      if (!row) continue;
      g.put(first + i, 0, row.text, { fg: row.fg });
      for (const [col, length] of row.marks ?? []) g.restyle(first + i, col, length, (s) => ({ ...s, reverse: true }));
    }
    const field = this[this.active];
    const { col, width } = this.place(field);
    const cursor = this.offer ? { row: this.questionRow, col: 1 } : { row: this.active === 'command' ? 1 : this.questionRow, col: col + field.column - field.offset(width, true) };
    return g.frame(cursor, this.heading, { insertMode: this.insertMode, alarm: this.message?.severity === 'error' });
  }
}
