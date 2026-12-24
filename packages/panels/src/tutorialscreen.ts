import { CommandError, EditSession, Grid, columnMap, defaultProfile, keepStart, messageText, nextHit, sliceColumns, textColumns, wrapLine, type Color, type EditHost, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import { TextField, note, type Navigator, type Screen } from './screen.ts';
import { layoutTutorial, pageStarts, type Piece, type TutorialLayout } from './tutoriallayout.ts';
import { TOPICS, type TutorialPart, type TutorialTopic } from './tutorialtext.ts';

/** Longer lines are hard to read, so a wider screen gets two columns or keeps some room. */
const MEASURE = 96;
const COLUMN_MEASURE = 88;
/** From this width on, a topic that is too long for one page has two columns. */
const TWO_COLUMNS = 120;
const COLUMN_GAP = 4;
/** A narrower screen has only the arrow in front of the command, as the other panels do. */
const NARROW = 35;
/** A lower screen has no blank rows around the text, and an even lower one no line with the keys. */
const ROOMY_SCREEN = 16;
const KEYS_SCREEN = 7;

/** The list of topics is a topic itself. Its first line is the text, so line 1 is topic 1. */
const CONTENTS: TutorialTopic = {
  id: '', name: '', title: '',
  parts: [
    { text: 'Type the number or the name of a topic and press [[Enter]].' },
    { terms: TOPICS.map((t, i) => [`${String(i + 1).padStart(2)}  ${t.name}`, t.title]) },
  ] satisfies TutorialPart[],
};
/** Titles in the list may be broken on a narrow screen rather than go below their names. */
const LIST_DESCRIPTION = 12;

/** Searching is all that the tutorial asks of an edit session, which must not touch any file. */
const refuse = async (): Promise<never> => { throw new CommandError('Not available here', 'This is not a command of the tutorial'); };
const SEARCH_HOST: EditHost = {
  save: refuse, readText: refuse, writeText: refuse, clipboardWrite: refuse, clipboardRead: refuse,
  clipboardList: () => [], runMacro: async () => undefined, loadProfile: defaultProfile, saveProfile: () => undefined,
};

/** A topic, or the list of topics, with the place that the user has reached in it. */
interface Place {
  readonly topic: TutorialTopic;
  /** Text at the top of the screen. It stays there when a new size breaks the lines at other places. */
  line: number;
  /** The screen shows a whole page. False after scrolling by single rows. */
  paged: boolean;
}
/** The text as it is on the screen: one column or two, each `height` rows high. */
interface View {
  readonly place: Place;
  readonly rows: number;
  readonly cols: number;
  readonly layout: TutorialLayout;
  readonly columns: 1 | 2;
  readonly width: number;
  readonly first: number;
  readonly height: number;
  /** First rows of the columns of all pages. */
  readonly starts: readonly number[];
}

/** The tutorial: a list of topics and one topic at a time. */
export class TutorialScreen implements Screen {
  readonly topic = 'MENU';
  private shownMessage: Message | undefined;
  private showLong = false;
  /** Where F3 goes back to: at most a topic, the list and a topic that was chosen there. */
  private places: Place[];
  private readonly command = new TextField();
  private insertMode = false;
  private top = 0;
  private view: View;
  private search: { topic: TutorialTopic; session: EditSession } | undefined;
  /** What FIND found, or where the user clicked or went with the arrows. The cursor is there until the next input. */
  private hit: { line: number; at: number } | undefined;
  private clicked: Position | undefined;
  /** Where the cursor is on the last screen. */
  private cursorAt: Position = { row: 1, col: 0 };

  /** Without a topic it starts with the list. */
  constructor(private readonly nav: Navigator, topic?: string) {
    const start = topic === undefined ? CONTENTS : (TOPICS.find((t) => t.id === topic) ?? TOPICS[0]!);
    this.places = [{ topic: start, line: 0, paged: true }];
    this.view = this.arrange(24, 80);
  }

  private get place(): Place {
    return this.places.at(-1)!;
  }

  get heading(): string {
    return this.place.topic === CONTENTS ? 'TUTORIAL' : `TUTORIAL - ${this.place.topic.title.toUpperCase()}`;
  }

  get message(): Message | undefined {
    return this.shownMessage;
  }
  set message(message: Message | undefined) {
    this.shownMessage = message;
    // A message that says what went wrong is worth the rows that it covers.
    this.showLong = message?.severity !== 'info' && this.explains;
  }

  private get messageWidth(): number {
    return Math.min(36, this.view.cols - 4);
  }

  /** The long message says more than what fits in the title. */
  private get explains(): boolean {
    const { message } = this;
    return !!message && (message.long !== message.short || textColumns(message.short) > this.messageWidth);
  }

  // ---------------------------------------------------------------- layout

  private arrange(rows: number, cols: number): View {
    const { place } = this;
    const first = rows < ROOMY_SCREEN ? 2 : 3;
    const height = Math.max(1, rows - first - (rows < KEYS_SCREEN ? 0 : rows < ROOMY_SCREEN ? 1 : 2));
    const least = place.topic === CONTENTS ? LIST_DESCRIPTION : undefined;
    let columns: 1 | 2 = 1;
    let width = Math.min(MEASURE, cols - 2);
    let layout = layoutTutorial(place.topic.parts, width, least);
    if (cols >= TWO_COLUMNS && layout.rows.length > height) {
      columns = 2;
      width = Math.min(COLUMN_MEASURE, Math.floor((cols - 2 - COLUMN_GAP) / 2));
      layout = layoutTutorial(place.topic.parts, width, least);
    }
    return { place, rows, cols, layout, columns, width, first, height, starts: pageStarts(layout.rows, height) };
  }

  /** Fits the text to the size of the screen, and keeps the place in it. */
  private measure(rows: number, cols: number): void {
    const { view, place } = this;
    if (view.place === place && view.rows === rows && view.cols === cols) return;
    this.view = this.arrange(rows, cols);
    const row = this.rowOf(place.line);
    this.top = place.paged ? this.pageOf(row) : row;
  }

  private rowOf(line: number, at = 0): number {
    const { rows } = this.view.layout;
    // The last row that starts at or before the place.
    const row = rows.findLastIndex((r) => r.pieces.some((p) => p.line === line && p.at <= at));
    return Math.max(0, row);
  }

  private get pages(): number[] {
    return this.view.starts.filter((_, i) => i % this.view.columns === 0);
  }

  /** First row of the page with this row. */
  private pageOf(row: number): number {
    return this.pages.findLast((start) => start <= row) ?? 0;
  }

  private moveTo(row: number, paged: boolean): void {
    this.top = Math.max(0, Math.min(this.pages.at(-1) ?? 0, row));
    const { rows } = this.view.layout;
    const shown = rows.slice(this.top).find((r) => r.pieces.length);
    this.place.line = shown?.pieces[0]?.line ?? 0;
    this.place.paged = paged || this.top === 0;
  }

  /** Goes a page up or down. False when there is none. */
  private turn(direction: 1 | -1): boolean {
    const { pages, top } = this;
    const to = direction > 0 ? pages.find((p) => p > top) : pages.findLast((p) => p < top);
    if (to === undefined) return false;
    this.moveTo(to, true);
    return true;
  }

  // ------------------------------------------------------------ navigation

  /** Shows another topic in place of this one, or above the list. */
  private show(topic: TutorialTopic): void {
    const next: Place = { topic, line: 0, paged: true };
    if (this.place.topic === CONTENTS) this.places.push(next);
    else this.places[this.places.length - 1] = next;
    this.refresh();
  }

  private showContents(): void {
    const at = this.places.findIndex((p) => p.topic === CONTENTS);
    if (at >= 0) this.places.length = at + 1;
    else this.places.push({ topic: CONTENTS, line: 0, paged: true });
    this.refresh();
  }

  private refresh(): void {
    this.leaveSpot();
    this.measure(this.view.rows, this.view.cols);
  }

  private leaveSpot(): void {
    this.hit = undefined;
    this.clicked = undefined;
  }

  private goBack(): void {
    if (this.places.length < 2) { this.nav.back(); return; }
    this.places.pop();
    this.refresh();
  }

  /** The topic with this number or name. */
  private named(text: string): TutorialTopic | undefined {
    return /^\d+$/.test(text) ? TOPICS[Number(text) - 1] : TOPICS.find((t) => t.name === text.toUpperCase());
  }

  /** Enter without a command: the next page, and after the last one the next topic. */
  private next(): void {
    const { topic } = this.place;
    if (topic === CONTENTS && this.clicked) {
      const line = this.rowAt(this.clicked)?.pieces[0]?.line ?? 0;
      const chosen = TOPICS[line - 1];
      if (chosen) { this.show(chosen); return; }
    }
    this.leaveSpot();
    if (this.turn(1)) return;
    const following = TOPICS[TOPICS.indexOf(topic) + 1];
    if (following) { this.show(following); return; }
    this.showContents();
    this.message = note('End of the tutorial');
  }

  /** A command of the command line or of a function key. False when it is not known. */
  private async run(text: string): Promise<boolean> {
    const [verb = '', operand = ''] = text.trim().split(/\s+/);
    const name = verb.toUpperCase();
    if (/^(F|FIND|SEEK)$/.test(name) && operand) { await this.find(text); return true; }
    switch (name) {
      case 'END': case 'CANCEL': case 'CAN': this.goBack(); return true;
      case 'RFIND': case 'RESET': case 'RES': await this.find(text); return true;
      case 'T': case 'TOC': case 'TOPICS': case 'TUTOR': this.showContents(); return true;
      case 'HELP':
        if (this.place.topic === CONTENTS) this.show(TOPICS[0]!);
        else this.showContents();
        return true;
      case 'UP': case 'DOWN': {
        this.leaveSpot();
        const direction = name === 'UP' ? -1 : 1;
        if (/^M/i.test(operand)) this.moveTo(direction * Infinity, true);
        else if (/^\d+$/.test(operand)) this.moveTo(this.top + direction * Number(operand), false);
        else this.turn(direction);
        return true;
      }
      case 'TOP': case 'BOTTOM': this.leaveSpot(); this.moveTo(name === 'TOP' ? 0 : Infinity, true); return true;
    }
    const topic = operand ? undefined : this.named(verb);
    if (topic) { this.show(topic); return true; }
    return this.nav.command(text);
  }

  /** An edit session does the search, so that FIND has the same operands and messages as in the editor. */
  private async find(command: string): Promise<void> {
    const { topic } = this.place;
    const { lines } = this.view.layout;
    if (this.search?.topic !== topic) {
      const session = new EditSession('TUTORIAL', 'TEXT', lines.map((text) => ({ text })), SEARCH_HOST, undefined, true);
      // F5 looks for the same text in the next topic.
      session.find = this.search?.session.find;
      this.search = { topic, session };
    }
    const { session } = this.search;
    session.message = undefined;
    const rc = await session.execute(command);
    this.leaveSpot();
    this.message = session.message;
    if (rc || session.cursor.zone !== 'text' || /^RES/i.test(command)) return;
    this.hit = { line: session.store.indexOf(session.cursor.id), at: session.cursor.col };
    const row = this.rowOf(this.hit.line, this.hit.at);
    if (!this.onScreen(row)) this.moveTo(this.pageOf(row), true);
  }

  // ----------------------------------------------------------------- input

  async handle(event: InputEvent): Promise<void> {
    switch (event.type) {
      case 'text': this.typeText(event.text); return;
      case 'paste': this.typeText(event.text.split(/\r?\n|\r/).find((l) => l.trim()) ?? ''); return;
      case 'wheel': this.scroll(event.lines); return;
      case 'mouse': if (event.action === 'down') this.click(event.at); return;
      case 'function': await this.runKey(this.nav.keyCommand(event.number)); return;
      case 'key':
        switch (event.key) {
          case 'Enter': await this.enter(); return;
          case 'PageUp': await this.runKey('UP'); return;
          case 'PageDown': await this.runKey('DOWN'); return;
          case 'Up': this.step(-1, 0); return;
          case 'Down': this.step(1, 0); return;
          case 'Left': case 'Right':
            // First through the command, and from its ends over the screen.
            if (this.clicked || this.hit || !this.command.key(event.key)) this.step(0, event.key === 'Left' ? -1 : 1);
            return;
          case 'Insert': this.insertMode = !this.insertMode; return;
          case 'Home': case 'End':
            // With nothing typed there is no text to move in, so these keys move in the topic.
            if (!this.command.value) { await this.runKey(event.key === 'Home' ? 'TOP' : 'BOTTOM'); return; }
        }
        this.leaveSpot();
        this.command.key(event.key);
    }
  }

  private async runKey(command: string): Promise<void> {
    if (command === 'HELP' && !this.showLong && this.explains) { this.showLong = true; return; }
    this.message = undefined;
    if (command) await this.run(command);
  }

  private async enter(): Promise<void> {
    const text = this.command.value.trim();
    this.message = undefined;
    if (!text) { this.next(); return; }
    // Coming back with SWAP must not show the old command again.
    this.command.value = '';
    this.command.cursor = 0;
    if (await this.run(text)) return;
    this.command.value = text;
    this.message = note('Invalid command', `"${text}" is not a topic or a command of the tutorial. T shows the list of topics.`, 'error');
  }

  private typeText(text: string): void {
    this.leaveSpot();
    this.command.insert(text, this.insertMode, this.fieldWidth);
  }

  private scroll(rows: number): void {
    this.leaveSpot();
    this.message = undefined;
    this.moveTo(this.top + rows, false);
  }

  /** The arrows move over the whole screen. At the first and the last row the text scrolls instead. */
  private step(rows: number, cols: number): void {
    const from = this.cursorAt;
    const { view, top } = this;
    if (rows && from.row === (rows < 0 ? view.first : view.rows - 1)) {
      this.scroll(rows);
      this.clicked = from;
      if (this.top !== top) return;
    }
    const to = { row: from.row + rows, col: from.col + cols };
    if (to.row < 0 || to.row >= view.rows || to.col < 0 || to.col >= view.cols) return;
    this.cursorTo(to);
  }

  /** Unlike a click, also to a place beside the command field in the first two rows. */
  cursorTo(at: Position): void {
    this.click(at);
    this.clicked = at;
    this.cursorAt = at;
  }

  private click(at: Position): void {
    this.leaveSpot();
    if (at.row > 1) { this.clicked = at; return; }
    const { command, fieldWidth } = this;
    const column = Math.max(0, at.col - this.fieldCol) + command.offset(fieldWidth, true);
    command.cursor = Math.min(command.value.length, columnMap(command.value).toIndex(column));
  }

  // ---------------------------------------------------------------- screen

  private get fieldWidth(): number {
    return Math.max(1, this.view.cols - this.fieldCol - 1);
  }

  private get fieldCol(): number {
    return this.view.cols < NARROW ? 6 : 14;
  }

  /** The rows of text in each column. A page ends where the next one starts, and not in the middle of a text. */
  private get visible(): (readonly [from: number, to: number])[] {
    const { starts, columns, height, layout } = this.view;
    const at = this.place.paged ? starts.indexOf(this.top) : -1;
    return Array.from({ length: columns }, (_, i) => {
      if (at < 0) return [this.top + i * height, Math.min(layout.rows.length, this.top + (i + 1) * height)] as const;
      const end = layout.rows.length;
      return [starts[at + i] ?? end, starts[at + i + 1] ?? end] as const;
    });
  }

  private onScreen(row: number): boolean {
    return this.visible.some(([from, to]) => row >= from && row < to);
  }

  /** Left edge of a column of text. */
  private columnAt(i: number): number {
    return 1 + i * (this.view.width + COLUMN_GAP);
  }

  private rowAt({ row, col }: Position): TutorialLayout['rows'][number] | undefined {
    const { first, columns, layout } = this.view;
    const i = columns === 2 && col >= this.columnAt(1) ? 1 : 0;
    const [from, to] = this.visible[i]!;
    const at = from + row - first;
    return row >= first && at < to ? layout.rows[at] : undefined;
  }

  /** Parts of each line that match the last FIND. */
  private found(): (line: number) => [number, number][] {
    const { search } = this;
    const { find, highlightFind } = search?.session ?? {};
    if (!search || search.topic !== this.place.topic || !find || !highlightFind) return () => [];
    const { re, cols } = search.session.compiled(find);
    return (line) => {
      const text = this.view.layout.lines[line] ?? '';
      const hits: [number, number][] = [];
      for (let h = nextHit(re, text, 0, cols); h; h = nextHit(re, text, h.end, cols)) hits.push([h.start, h.end]);
      return hits;
    };
  }

  /** The line with the keys, with as many words as it has room for. */
  private keyLine(): readonly (readonly [key: string, text: string])[] {
    const { topic } = this.place;
    const more = this.pages.some((p) => p > this.top);
    const scrolls = this.pages.length > 1;
    const following = TOPICS[TOPICS.indexOf(topic) + 1];
    const variants = more ? ['Next page', 'Next page', 'Next']
      : topic === CONTENTS ? ['First topic', 'First topic', 'First']
      : following ? [`Next topic: ${following.title}`, 'Next topic', 'Next'] : ['List of topics', 'Topics', 'List'];
    const lines = variants.map((enter, i) => [
      ['F1', topic === CONTENTS ? 'Help' : i < 2 ? 'Topics' : 'List'], ['F3', 'Back'],
      ...(scrolls ? [['F7 F8', i < 2 ? 'Page' : '']] as const : []), ['Enter', enter],
    ] as const);
    const fits = (line: (typeof lines)[number]): boolean => line.reduce((n, [key, text]) => n + key.length + text.length + 4, 0) <= this.view.cols;
    return lines.find(fits) ?? lines.at(-1)!;
  }

  render(rows: number, cols: number): ScreenFrame {
    this.measure(rows, cols);
    const g = new Grid(rows, cols);
    const { pages, view, command } = this;
    const { first, layout } = view;
    const page = pages.indexOf(this.pageOf(this.top)) + 1;
    this.drawTitle(g, pages.length > 1 ? [`PAGE ${page} OF ${pages.length}`, `${page}/${pages.length}`] : ['']);
    g.put(1, 1, cols < NARROW ? '===>' : 'COMMAND ===>', { fg: 'white' });
    const shift = command.offset(this.fieldWidth, true);
    g.field(1, this.fieldCol, this.fieldWidth, sliceColumns(command.value, shift, this.fieldWidth), 'red');

    let cursor: Position = this.clicked ?? { row: 1, col: this.fieldCol + command.column - shift };
    const hits = this.found();
    this.visible.forEach(([from, to], column) => {
      for (let i = from; i < to; i++) {
        for (const piece of layout.rows[i]?.pieces ?? []) {
          const row = first + i - from;
          const col = this.columnAt(column) + piece.col;
          this.drawPiece(g, row, col, piece, hits(piece.line));
          const { hit } = this;
          if (hit && hit.line === piece.line && hit.at >= piece.at && hit.at < piece.at + piece.text.length) cursor = { row, col: col + hit.at - piece.at };
        }
      }
    });
    if (rows >= KEYS_SCREEN) {
      let col = 1;
      for (const [key, text] of this.keyLine()) {
        g.put(rows - 1, col, key, { fg: 'turquoise' });
        g.put(rows - 1, col + key.length + 1, text, { fg: 'blue' });
        col += key.length + (text ? text.length + 1 : 0) + (cols < 60 ? 2 : 3);
      }
    }
    if (this.showLong && this.message) {
      wrapLine(this.message.long, cols - 2).slice(0, rows - 2).forEach((text, i) => g.put(2 + i, 0, ` ${text}`.padEnd(cols), { fg: 'white' }));
    }
    const frame = g.frame(cursor, this.heading, { insertMode: this.insertMode, alarm: this.message?.severity === 'error' });
    // From the frame, because a window that became smaller has moved the cursor.
    this.cursorAt = frame.cursor;
    return frame;
  }

  private drawPiece(g: Grid, row: number, col: number, piece: Piece, hits: readonly (readonly [number, number])[]): void {
    g.put(row, col, piece.text, { fg: piece.fg });
    for (const [a, b] of hits) {
      const from = Math.max(a, piece.at);
      // As in the editor. A match that was broken into two rows is marked in both.
      g.restyle(row, col + from - piece.at, Math.min(b, piece.at + piece.text.length) - from, () => ({ fg: 'white' satisfies Color, reverse: true }));
    }
  }

  /** The name on the left and the page or the message on the right, as on the panels with lists. */
  private drawTitle(g: Grid, position: readonly string[]): void {
    const tails = this.message ? [messageText(keepStart(this.message.short, this.messageWidth))] : position;
    const roomFor = (tail: string): number => g.cols - 2 - (tail ? textColumns(tail) + 2 : 0);
    // A narrow screen has no room for the word TUTORIAL, and then none for the word PAGE.
    const short = this.heading.replace('TUTORIAL - ', '');
    const tail = tails.find((t) => textColumns(short) < roomFor(t)) ?? tails.at(-1) ?? '';
    const room = roomFor(tail);
    const name = [this.heading, short].find((n) => textColumns(n) < room) ?? keepStart(short, room - 1);
    g.put(0, 1, sliceColumns(room > 12 ? `${name} ` : '', 0, room, '-') + (tail && ` ${tail} `), { fg: 'white' });
  }
}
