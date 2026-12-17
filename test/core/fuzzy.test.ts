import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FuzzyMatcher, PICK, toleranceOf, type Columns, type Context, type EditSession, type Hit } from '@ispf/core';
import { cmd, lc, open, texts } from './helpers.ts';

const ALL: Columns = { start: 0, end: Infinity, exact: false };
const found = (string: string, text: string, context: Context = 'CHARS', caps = false): string[] =>
  new FuzzyMatcher(string, context, caps).hits(text, ALL).map((h) => text.slice(h.start, h.end));
const visible = (s: EditSession): string[] => s.dataLines().filter((l) => !l.excluded).map((l) => l.text);
/** Text of the cells that show hits: white in reverse color. */
const marks = (s: EditSession): string[] => s.render().lines.flatMap((line) => line.filter((r) => r.reverse && r.fg === 'white').map((r) => r.text));
const at = (s: EditSession): [number, number] => [s.store.numberAt(s.store.indexOf(s.cursor.id)), s.cursor.col];

// --------------------------------------------------------------- reference

/** One symbol of the simple matcher: `class` is w(ord), o(ther) or s(eparator). */
interface Simple { code: string; class: string; raw: string; start: number; end: number }

/** Reads text with the characters that the property test uses. */
function simple(text: string): Simple[] {
  return [...text.matchAll(/[ _-]{1,2}(?![ _-])|[ _-]+|[a-zA-Z\d]'(?=[a-zA-Z\d])|[^]/g)].flatMap((m): Simple[] => {
    const raw = m[0];
    const start = m.index;
    const one = (r: string, from: number, kind: string): Simple => ({ code: kind === 's' ? '' : r.toUpperCase(), class: kind, raw: r, start: from, end: from + r.length });
    if (/^.'$/.test(raw)) return [one(raw.charAt(0), start, 'w'), one("'", start + 1, 's')];
    if (/^[ _-]/.test(raw)) return [one(raw, start, raw.length > 2 ? 'o' : 's')];
    return [one(raw, start, /\w/.test(raw) ? 'w' : 'o')];
  });
}
function edge(s: Simple[], i: number): boolean {
  const [a, b, c] = [s[i - 1], s[i], s[i + 1]];
  if (!a || !b || a.class !== 'w' || b.class !== 'w') return true;
  if (/\d/.test(a.raw) !== /\d/.test(b.raw)) return true;
  return /[A-Z]/.test(b.raw) && (/[a-z]/.test(a.raw) || (c?.class === 'w' && /[a-z]/.test(c.raw)));
}

/** The obvious way: the edit distance of every possible place, then the best one for each end, and of these the best ones first. */
function reference(string: string, text: string, context: Context): Hit[] {
  const s = simple(text);
  const all = simple(string.trim().replace(/^[ _-]+|[ _-]+$/g, ''));
  const p = all.flatMap((x, i) => (x.class === 's' ? [] : [{ ...x, free: i > 0 && edge(all, i) }]));
  const letters = p.filter((x) => x.class === 'w').length;
  const tolerance = toleranceOf(letters);
  const alnum = (i: number): boolean => /[a-zA-Z0-9]/.test(text.charAt(i));
  const fits = (a: number, b: number): boolean => {
    const before = alnum(s[a]!.start - 1);
    const after = alnum(s[b]!.end);
    return context === 'CHARS' || (before === (context === 'SUFFIX') && after === (context === 'PREFIX'));
  };
  const distance = (a: number, b: number): number => {
    const d: number[][] = [];
    for (let j = 0; j <= b - a + 1; j++) {
      const x = j ? s[a + j - 1] : undefined;
      const y = j > 1 ? s[a + j - 2] : undefined;
      const row: number[] = [];
      for (let i = 0; i <= p.length; i++) {
        const short = letters < 5;
        const q = p[i - 1];
        const ways: number[] = [i === 0 && j === 0 ? 0 : Infinity];
        if (q && !(short && i === 1)) ways.push(row[i - 1]! + 1);
        if (x) {
          if (x.class === 's') { if (i > 0 && i < p.length) ways.push(d[j - 1]![i]! + (p[i]!.free ? 0 : 1)); }
          else {
            if (x.class === 'w' && !(short && i === 0)) ways.push(d[j - 1]![i]! + 1);
            if (q && q.code === x.code) ways.push(d[j - 1]![i - 1]!);
            else if (q && x.class === 'w' && !(short && i === 1)) ways.push(d[j - 1]![i - 1]! + 1);
            if (i > 1 && j > 1 && x.class === 'w' && y?.class === 'w' && p[i - 2]!.code === x.code && q!.code === y.code) ways.push(d[j - 2]![i - 2]! + 1);
          }
        }
        row.push(Math.min(...ways));
      }
      d.push(row);
    }
    return d.at(-1)!.at(-1)!;
  };
  const places: { a: number; b: number; mistakes: number; score: number }[] = [];
  for (let a = 0; a < s.length; a++) {
    for (let b = a; b < s.length; b++) {
      if (s[a]!.class === 's' || s[b]!.class === 's' || !fits(a, b)) continue;
      const mistakes = distance(a, b);
      const plural = s[b + 1]?.code === 'S' && edge(s, b + 2);
      const inside = (edge(s, a) ? 0 : 1) + (edge(s, b + 1) || plural ? 0 : 1);
      if (mistakes === 0 || mistakes + inside <= tolerance) places.push({ a, b, mistakes, score: mistakes ? mistakes + inside : 0 });
    }
  }
  // Those without a mistake from left to right, and then the best ones. A longer place wins.
  places.sort((x, y) => x.score - y.score || x.mistakes - y.mistakes || x.a - y.a || y.b - x.b);
  const taken: typeof places = [];
  const free = (x: (typeof places)[0]): boolean => !taken.some((y) => x.a <= y.b && y.a <= x.b);
  for (const x of places) if (!x.mistakes && free(x)) taken.push(x);
  for (let rest = places; rest.length;) {
    rest = rest.filter((x) => x.mistakes && free(x));
    const ends = new Set<number>();
    for (const x of rest.filter((y) => !ends.has(y.b) && ends.add(y.b))) if (free(x)) taken.push(x);
  }
  return taken.sort((x, y) => x.a - y.a).map((x) => ({ start: s[x.a]!.start, end: s[x.b]!.end }));
}

describe('the fuzzy matcher', () => {
  it('allows more mistakes in longer strings', () => {
    expect([1, 2, 3, 6, 7, 11, 12, 80].map(toleranceOf)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(found('id', 'ad id ide is')).toEqual(['id', 'id']);
    expect(found('configuration', 'konfigurashon configuratoin comfiguration considered')).toEqual(['konfigurashon', 'configuratoin', 'comfiguration']);
  });

  it('finds missing, extra, wrong and swapped letters in any case', () => {
    expect(found('customer', 'custmer custommer CUSTONER cutsomer Customer custard')).toEqual(['custmer', 'custommer', 'CUSTONER', 'cutsomer', 'Customer']);
    expect(found('lenght', 'x.length = lengths(4)')).toEqual(['length', 'length']);
  });

  it('finds other separators and styles', () => {
    const line = 'customer_name, customer-name customerName "customer name" CUSTOMER.NAME CustomerName customername';
    const all = ['customer_name', 'customer-name', 'customerName', 'customer name', 'CUSTOMER.NAME', 'CustomerName', 'customername'];
    for (const string of ['customer_name', 'customer-name', 'customerName', 'customer name', 'custmer_name', 'customer nmae', 'customername']) expect(found(string, line)).toEqual(all);
    expect(found("don't", 'dont don\u2019t "don" t')).toEqual(['dont', 'don\u2019t', 'don']);
  });

  it('is not noisy: places with mistakes are whole words, and exact ones are anywhere', () => {
    expect(found('count', 'content context county discounts cout account const amount')).toEqual(['count', 'count', 'cout', 'count']);
    expect(found('for', 'or four nor')).toEqual(['four']);
    expect(found('text', 'next test')).toEqual(['test']);
    // With two mistakes allowed, one end may be inside a word if there is only one mistake.
    expect(found('custmer', 'getcustomer customerid')).toEqual(['customer', 'customer']);
    expect(found('custmer', 'foo(cust, merge)')).toEqual([]);
    // A gap between two columns is no separator.
    expect(found('customer name', 'customer    name')).toEqual([]);
    expect(found('customer    name', 'customer    name')).toEqual(['customer    name']);
  });

  it('CAPS counts a letter in the other case as a mistake', () => {
    expect(found('Customer', 'Customer customer Custmer CUSTOMER', 'CHARS', true)).toEqual(['Customer', 'customer', 'Custmer']);
    expect(found('Line', 'Line line Lines Lime', 'CHARS', true)).toEqual(['Line', 'Line', 'Lime']);
  });

  it('never cuts a character', () => {
    expect(found('resume', 'résumé re\u0301sume\u0301 RESUME')).toEqual(['résumé', 're\u0301sume\u0301', 'RESUME']);
    expect(found('stra\u00dfe', 'STRA\u00dfE strase')).toEqual(['STRA\u00dfE', 'strase']);
    expect(found('\u9867\u5ba2\u540d\u524d', '\u65b0\u9867\u5ba2\u306e\u540d\u524d\u3067\u3059')).toEqual(['\u9867\u5ba2\u306e\u540d\u524d']);
    expect(found('custmer', '\u{1f600}customer\u{1f600}')).toEqual(['customer']);
    expect(found('hello \u{1f600}', 'helo \u{1f600}\u{1f3fd} x')).toEqual(['helo \u{1f600}\u{1f3fd}']);
    fc.assert(fc.property(fc.string({ unit: fc.constantFrom('a', 'b', 'e\u0301', '\u{1f600}', '\u{1f468}\u200d\u{1f469}', '漢', '\u{20bb7}', ' ', '\ud83d'), maxLength: 12 }),
      fc.string({ unit: fc.constantFrom('a', 'b', 'e', '漢', '\u{20bb7}', '\u{1f600}'), minLength: 1, maxLength: 6 }), (text, string) => {
        const clusters = new Set([...new Intl.Segmenter('en').segment(text)].map((c) => c.index).concat(text.length));
        let last = 0;
        for (const h of new FuzzyMatcher(string).hits(text, ALL)) {
          expect(h.start).toBeGreaterThanOrEqual(last);
          expect(h.end).toBeGreaterThan(h.start);
          expect([clusters.has(h.start), clusters.has(h.end)]).toEqual([true, true]);
          last = h.end;
        }
      }), { numRuns: 1500 });
  });

  it('finds the same as the simple table of edit distances', () => {
    const unit = fc.constantFrom('a', 'b', 'c', 'a', 'b', 'A', 'B', 's', '1', ' ', '_', '(', "'");
    const context = fc.constantFrom<Context>('CHARS', 'CHARS', 'WORD', 'PREFIX', 'SUFFIX');
    const string = fc.string({ unit, minLength: 1, maxLength: 14 }).filter((x) => /[a-z1(]/i.test(x) && !/^'|'$/.test(x.trim()) && !/[ _-]{3}/.test(x));
    // Near copies of the string, so that there are many places with a few mistakes.
    const near = string.chain((x) => fc.array(fc.tuple(fc.nat(x.length), fc.nat(2), unit), { maxLength: 4 }).map((edits) => edits.reduce((t, [i, n, c]) => t.slice(0, i) + (n ? c : '') + t.slice(i + (n < 2 ? 1 : 0)), x)).map((t) => [x, t] as const));
    fc.assert(fc.property(near, fc.string({ unit, maxLength: 6 }), fc.string({ unit, maxLength: 14 }), context, ([x, copy], before, after, c) => {
      const text = before + copy + after;
      expect(new FuzzyMatcher(x, c).hits(text, ALL)).toEqual(reference(x, text, c));
    }), { numRuns: 6000 });
  }, 60_000);

  it('takes time in proportion to the length of a line', () => {
    const time = (text: string, string: string): number => {
      const m = new FuzzyMatcher(string);
      const from = performance.now();
      m.hits(text, ALL);
      return performance.now() - from;
    };
    for (const [unit, string] of [['a', 'a'.repeat(60)], ['custmoer ', 'customer'], ['ab', 'ba'.repeat(30)]] as const) {
      expect(time(unit.repeat(1_000_000 / unit.length), string)).toBeLessThan(3000);
    }
  }, 30_000);
});

describe('FIND … FUZZY', () => {
  const source = ['const customerName = 1;', 'plain line', 'CUSTMER_NAME: 2', 'customer-nmae', 'the customer'];

  it('shows all similar lines after EXCLUDE ALL', async () => {
    const s = open(source);
    await cmd(s, 'exclude all');
    await cmd(s, "find 'custmer name' fuzzy all");
    expect(visible(s)).toEqual([source[0], source[2], source[3]]);
    expect(s.message?.short).toBe("3 similar to 'custmer name'");
    expect(s.message?.long).toBe("3 similar to 'custmer name' found on 3 lines: 'customerName', 'CUSTMER_NAME', 'customer-nmae'");
    expect(s.findCounts).toEqual([3, 3]);
    expect(marks(s)).toEqual(['customerName', 'CUSTMER_NAME', 'customer-nmae']);
  });

  it('says what it found, also when there is nothing', async () => {
    const s = open(source);
    await cmd(s, 'find custmer fuzzy');
    expect(s.message?.short).toBe("Found 'customer'");
    expect(s.message?.long).toBe("'customer' is similar to 'custmer'");
    expect(at(s)).toEqual([1, 6]);
    await cmd(s, 'find plaim fuzzy all');
    expect(s.message?.short).toBe("Found 'plain'");
    expect(await s.execute('find elephant fuzzy')).toBe(4);
    expect(s.message?.short).toBe("Nothing similar to 'elephant'");
    await cmd(s, 'exclude plaim fuzzy first');
    expect(s.message?.short).toBe("Excluded 'plain'");
    expect(visible(s)).not.toContain('plain line');
  });

  it('F5 goes through the hits in both directions', async () => {
    const s = open(['custmer custommer', 'x', 'cutsomer']);
    const steps = async (command: string): Promise<[number, number][]> => {
      const out: [number, number][] = [];
      await cmd(s, command);
      for (let i = 0; i < 4; i++) { out.push(at(s)); await s.runKey('RFIND'); }
      return out;
    };
    expect(await steps('find customer fuzzy first')).toEqual([[1, 0], [1, 8], [3, 0], [3, 0]]);
    expect(await steps('find customer fuzzy last')).toEqual([[3, 0], [1, 8], [1, 0], [1, 0]]);
    expect(await steps('find customer fuzzy all')).toEqual([[1, 0], [1, 8], [3, 0], [3, 0]]);
    await cmd(s, 'find customer fuzzy last');
    await cmd(s, 'find customer fuzzy prev');
    expect(at(s)).toEqual([1, 8]);
  });

  it('works with words, columns, labels, hidden and picked lines', async () => {
    const s = open(['custmer customers', 'newcustmer custmerid', 'custmer']);
    const hits = async (operands: string): Promise<number> => { await cmd(s, `seek customer fuzzy all ${operands}`); return s.message?.severity === 'warning' ? 0 : s.seekCounts[0]; };
    expect(await hits('')).toBe(5);
    expect(await hits('word')).toBe(3);
    expect(await hits('prefix')).toBe(2);
    expect(await hits('suffix')).toBe(1);
    expect(await hits('1 7')).toBe(2);
    expect(await hits('9')).toBe(1);
    expect(await hits('.zf .zf')).toBe(2);
    lc(s, 3, PICK.line);
    await cmd(s, '');
    expect(await hits(PICK.operand)).toBe(1);
    expect(s.message?.long).toBe("'custmer' is similar to 'customer' in the picked lines");
    await cmd(s, 'exclude all .zf .zf');
    expect(await hits('x')).toBe(2);
    expect(await hits('nx')).toBe(3);
  });

  it('is refused where it could do harm or has no meaning', async () => {
    const s = open(source);
    for (const [command, long] of [
      ['change custmer customer fuzzy all', /^CHANGE does not take FUZZY/], ["find p'###' fuzzy", /not for a picture$/], ["find x'4142' fuzzy", /not for a hex string$/],
      ["find r'a+' fuzzy", /not for a regular expression$/], ["find rc'a+' fuzzy", /not for a regular expression$/], ["find '--' fuzzy", /more than blanks and separators$/],
    ] as const) {
      await cmd(s, command);
      expect(s.message?.long).toMatch(long);
      expect(s.message?.severity).toBe('error');
    }
    expect(texts(s)).toEqual(source);
    await cmd(s, "find '' fuzzy");
    expect(s.message?.short).toBe('Invalid string');
  });
});

describe('CAPS and NOCAPS', () => {
  const lines = ['Abc', 'abc', 'ABC', 'Ärger', 'ärger'];
  /** Numbers of the lines that a search finds. */
  const where = async (operands: string): Promise<string> => {
    const s = open(lines);
    await cmd(s, 'exclude all');
    await cmd(s, `find ${operands} all`);
    if (s.message?.severity === 'error') return s.message.short;
    return s.dataLines().flatMap((l, i) => (l.excluded ? [] : [i + 1])).join('');
  };

  it('compare every type of string exactly or in any case', async () => {
    for (const [string, plain, caps, noCaps] of [
      ['Abc', '123', '1', '123'], ["'Abc'", '123', '1', '123'], ["T'Abc'", '123', '1', '123'], ["C'Abc'", '1', '1', '123'], ["X'416263'", '1', '1', '123'],
      ["R'A.c'", '123', '1', '123'], ["RC'A.c'", '1', '1', '123'], ["P'Ab@'", '1', '1', '123'], ['Är', '45', '4', '45'], ["P'Ä='", '4', '4', '45'], ["C'Är'", '4', '4', '45'],
    ] as const) {
      expect([string, await where(string), await where(`${string} caps`), await where(`nocaps ${string}`)]).toEqual([string, plain, caps, noCaps]);
    }
    expect(await where("P'>' caps")).toBe('13');
    expect(await where("P'>' nocaps")).toBe('Conflicting operands');
    expect(await where('Abc caps nocaps')).toBe('Conflicting operands');
    // As with other strings, the Kelvin sign is not a k.
    const s = open(['\u212a']);
    await cmd(s, "find p'k' nocaps");
    expect(s.message?.severity).toBe('warning');
  });

  it('work in CHANGE, EXCLUDE and SEEK, with repeats and marks', async () => {
    const s = open(lines.slice(0, 3));
    await cmd(s, 'find Abc caps');
    expect(s.message?.short).toBe("CHARS 'Abc' CAPS found");
    expect(marks(s)).toEqual(['Abc']);
    await cmd(s, 'change abc z caps');
    expect(texts(s)).toEqual(['Abc', 'z', 'ABC']);
    await s.runKey('RCHANGE');
    expect(texts(s)).toEqual(['Abc', 'z', 'ABC']);
    await cmd(s, "change c'abc' y nocaps first");
    await s.runKey('RCHANGE');
    expect(texts(s)).toEqual(['y', 'z', 'y']);
    await cmd(s, "exclude 'Y' caps all");
    expect(s.message?.short).toBe("No CHARS 'Y' CAPS found");
    await cmd(s, "exclude 'Y' nocaps all");
    expect(visible(s)).toEqual(['z']);
  });

  it('take the string as typed when the profile has CAPS ON', async () => {
    const s = open(['abc Abc']);
    await cmd(s, 'caps on');
    await cmd(s, 'find Abc caps');
    expect(at(s)).toEqual([1, 4]);
    // As before, CAPS ON makes a plain replacement upper case; the type C keeps it.
    await cmd(s, 'change Abc Xyz caps');
    expect(texts(s)).toEqual(['abc XYZ']);
    await cmd(s, "change abc c'Xyz' caps first");
    expect(texts(s)).toEqual(['Xyz XYZ']);
    expect(s.profile.caps).toBe(true);
  });

  it('with FUZZY, CAPS makes a wrong case a mistake, as does C', async () => {
    const s = open(['Customer', 'customer', 'CUSTOMER', 'Custmer']);
    for (const operands of ['Customer caps', "c'Customer'"]) {
      await cmd(s, `seek ${operands} fuzzy all`);
      expect(s.seekCounts[0]).toBe(3);
    }
    expect(s.message?.short).toBe("3 similar to 'Customer'");
    await cmd(s, "seek c'Customer' fuzzy nocaps all");
    expect(s.seekCounts[0]).toBe(4);
    expect(s.message?.short).toBe("4 similar to 'Customer' NOCAPS");
  });
});

describe('the words CAPS, NOCAPS and FUZZY', () => {
  it('are strings in quotes, or when there is no other string', async () => {
    const s = open(['fuzzy', 'nocaps', 'caps', 'CAPS fuzy']);
    const hits = async (operands: string): Promise<number> => { await cmd(s, `seek ${operands} all`); expect(s.message?.severity).not.toBe('error'); return s.seekCounts[0]; };
    expect(await hits('fuzzy')).toBe(1);
    expect(await hits("'FUZZY'")).toBe(1);
    expect(await hits('fuzzy fuzzy')).toBe(2);
    expect(await hits('nocaps')).toBe(1);
    expect(await hits("'NOCAPS'")).toBe(1);
    expect(await hits('caps')).toBe(3);
    expect(await hits("'CAPS'")).toBe(3);
    expect(await hits('CAPS caps')).toBe(1);
  });

  it('are strings in front of columns', async () => {
    const s = open(['caps', '  nocaps', '    caps fuzzy', 'caps5 5']);
    const hits = async (operands: string): Promise<number> => {
      await cmd(s, `seek ${operands} all`);
      expect(s.message?.severity, operands).not.toBe('error');
      return s.seekCounts[0];
    };
    expect(await hits('caps 1 5')).toBe(2);
    expect(await hits('caps 5')).toBe(2);
    expect(await hits('nocaps 1 8')).toBe(1);
    expect(await hits('fuzzy 1 9')).toBe(0);
    expect(await hits('fuzzy 10')).toBe(1);
    expect(await hits('caps 1 5 prefix')).toBe(1);
    // With a string, the word is an operand as before, also when the string is a number in quotes.
    expect(await hits("'5' caps 1 5")).toBe(1);
    expect(await hits('5 caps')).toBe(2);
    expect(await hits('caps caps 1 5')).toBe(2);
    await cmd(s, 'find caps 1 5 all');
    expect(s.message?.short).toBe("2 CHARS 'caps'");
    await cmd(s, 'exclude fuzzy 10 all');
    expect(s.dataLines().map((l) => !!l.excluded)).toEqual([false, false, true, false]);
  });

  it('CHANGE asks for quotes, so that a forgotten string changes nothing', async () => {
    const s = open(['caps', 'abc']);
    await cmd(s, 'change abc caps all');
    expect(s.message?.long).toBe('CHANGE needs two strings. CAPS is an operand here; put it in quotes to use the word');
    expect(texts(s)).toEqual(['caps', 'abc']);
    await cmd(s, "change 'caps' 'fuzzy' all");
    expect(texts(s)).toEqual(['fuzzy', 'abc']);
  });

  it('an asterisk takes only the string of the last search', async () => {
    const s = open(['Abc', 'abc', 'abd']);
    await cmd(s, 'find abc fuzzy all');
    expect(s.findCounts[0]).toBe(3);
    await cmd(s, 'change * z caps all');
    expect(texts(s)).toEqual(['Abc', 'z', 'abd']);
  });
});
