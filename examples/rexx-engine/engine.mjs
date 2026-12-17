#!/usr/bin/env node
// A sample REXX engine for the ISPF editor. Copy it to connect another interpreter.
//
// It shows the whole protocol (docs/rexx-engines.md) but only a tiny part of REXX:
// one clause per line, host commands in quotes, SAY, PULL and EXIT with a number,
// a string or a variable. Put your interpreter where `run` is.
//
// The editor starts this program once for every macro, with two arguments:
// the REXX LIBRARY setting (may be empty) and the process id of the editor.
import { readSync, writeSync } from 'node:fs';

// ------------------------------------------------------------------ messages

/** Reads exactly `size` bytes, or ends the program when the editor has gone. */
function read(size) {
  const out = Buffer.alloc(size);
  for (let at = 0; at < size; ) {
    let n = 0;
    try {
      n = readSync(0, out, at, size - at, null);
    } catch (e) {
      if (e.code === 'EAGAIN') continue;
      throw e;
    }
    if (n === 0) process.exit(0);
    at += n;
  }
  return out;
}

/** A message is a length, one letter, and strings that each have their own length. */
function receive() {
  const body = read(read(4).readUInt32LE(0));
  const strings = [];
  for (let at = 1; at < body.length; ) {
    const size = body.readUInt32LE(at);
    strings.push(body.toString('utf8', at + 4, at + 4 + size));
    at += 4 + size;
  }
  return { type: String.fromCharCode(body[0]), strings };
}

function send(type, ...strings) {
  const parts = [Buffer.from(type)];
  for (const s of strings) {
    const bytes = Buffer.from(String(s));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    parts.push(size, bytes);
  }
  const body = Buffer.concat(parts);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  const message = Buffer.concat([size, body]);
  for (let at = 0; at < message.length; ) at += writeSync(1, message, at);
}

// --------------------------------------------------------------- interpreter

const variables = new Map();

/** Runs a host command. The editor may ask for variables before it answers. */
function command(environment, text) {
  send('C', environment, text);
  for (;;) {
    const { type, strings } = receive();
    if (type === 'G') {
      // For each name: 1 and the value, or 0 and nothing.
      send('V', ...strings.flatMap((name) => (variables.has(name.toUpperCase()) ? ['1', variables.get(name.toUpperCase())] : ['0', ''])));
    } else if (type === 'R') {
      const [rc, ...set] = strings;
      for (let i = 0; i < set.length; i += 2) variables.set(set[i].toUpperCase(), set[i + 1]);
      variables.set('RC', rc);
      return;
    }
  }
}

function value(text) {
  const quoted = /^(['"])(.*)\1$/.exec(text);
  if (quoted) return quoted[2];
  return variables.get(text.toUpperCase()) ?? text.toUpperCase();
}

/** Runs a program and gives the number of its EXIT. */
function run(source, environment) {
  for (const line of source.replace(/\/\*.*?\*\//gs, '').split('\n')) {
    const clause = line.trim();
    const [, verb = '', rest = ''] = /^(\w*)\s*(.*)$/.exec(clause) ?? [];
    if (!clause) continue;
    else if (/^['"]/.test(clause)) command(environment, value(clause));
    else if (/^say$/i.test(verb)) send('O', value(rest));
    else if (/^pull$/i.test(verb)) {
      send('P');
      variables.set(rest.toUpperCase(), receive().strings[0]);
    } else if (/^exit$/i.test(verb)) return Number(value(rest || '0'));
    else throw new Error(`This sample does not know: ${clause}`);
  }
  return 0;
}

// ---------------------------------------------------------------------- start

const start = receive();
const [, source, args, environment] = start.strings;
variables.set('ARGS', args);
try {
  send('D', 0, run(source, environment), '');
} catch (e) {
  // The last line on standard error is the message that the user sees.
  process.stderr.write(`${e.message}\n`);
  send('D', -1, 0, '');
}
