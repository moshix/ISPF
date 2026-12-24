# Connecting another REXX

The editor does not contain a REXX interpreter. It starts an *engine program* for every macro and talks to it through standard input and output. The engine for Regina is in `native/regina-helper`. To use another REXX, write a program like it and name that program in option 0.7.

`examples/rexx-engine/engine.mjs` is a complete small engine that you can copy.

## Starting

```
engine <library> <process id of the editor>
```

`<library>` is the REXX LIBRARY setting of option 0.7, and can be empty. The program runs one macro and ends. On Windows it must be an `.exe`. On macOS and Linux it can also be a script that starts with `#!` and has execute permission. The editor adds `/opt/homebrew/bin` and `/usr/local/bin` to PATH. If `#!/usr/bin/env` still does not find your program in the window version, write its full path after `#!`.

The editor must know whether a program is REXX or a CLIST. A file in `~/.rexx` without an extension and without a REXX comment at the start can be recognised as a CLIST, when its first word is `PROC`, `CONTROL`, `ISPEXEC` or `ISREDIT`. Start it with `/* REXX */`, or give it the extension `.rexx`.

## Messages

Every message has the same form. Numbers are 4 bytes, unsigned, with the lowest byte first.

```
length of the rest | type: one letter | for each string: its length, its bytes
```

Strings are UTF-8. A number inside a message, such as a return code, is sent as decimal text.

| From the editor | Strings | Meaning |
|---|---|---|
| `S` | name, source, arguments, default environment, environments... | Run this program. Always the first message |
| `R` | return code, then name and value pairs | The command is done. Set RC and these variables |
| `G` | names | The command needs the values of these variables |
| `N` | none | The command needs all variables that have a value. Only for an engine that asked for it, see `C` |
| `L` | text | The answer to `P` |

| From the engine | Strings | Meaning |
|---|---|---|
| `C` | environment, command, and `N` if you like | Run a host command, then wait for `R`. The third string `N` says that the engine understands the message `N` |
| `V` | for each name: `1` and the value, or `0` and an empty string | The answer to `G` |
| `A` | name and value pairs | The answer to `N` |
| `O` | text | A line from SAY |
| `T` | text | A line from TRACE |
| `P` | none | PULL needs a line. Wait for `L` |
| `D` | status, return code, result | The macro ended. Status 0 is normal. Anything else is a REXX error |
| `E` | text | The interpreter cannot run |

REXX programs that a CLIST calls may not use the system shell. The editor cannot check that with an engine of your own, so it does not start one for them: the CLIST gets return code 20 and a message. Only the helper for Regina gets the message for this, `X`, with the same strings as `S`.

This does not cover files. A CLIST can write files, also into a macro folder, and such a file can be run later, by you or by another program. Then it is an ordinary program, which may use the system shell.

After `C`, the editor may send `G` and `N` several times before `R`. Send the next `C` only after `R`. After `D`, end the program.

`N` is for option 7.3 of Dialog Test, which lists the variables of a program that waits at a breakpoint. ISPF knows only names of up to 8 characters, so leave out stems and longer names. An engine without `N` works too: the list then has only the variables that the program used in its dialog services.

A message can have up to 64 MB. The editor stops the macro when it gets a longer message, an unknown letter, or a status or return code that is not a whole number.

## What the interpreter must support

- **Host commands.** It must pass commands for the environments in the `S` message to the engine program. Today these are `TSO` (the default), `ISREDIT` and `ISPEXEC`. Commands for other environments are its own business.
- **Variables.** The engine must read and set variables of the running program from outside. `'(LINE) = LINE 5'` sets the variable LINE, for example.
- **SAY, TRACE and PULL.** They must go through messages, because standard input and output are in use.

Interpreters with the classic REXX SAA interface (`RexxStart`, `RexxRegisterSubcomExe`, `RexxVariablePool` and the system exits for input and output) have all of this. `helper.c` is a good start for them.

## Errors and stopping

- For a REXX error, write the text to standard error and send `D` with the error number. The user sees the last line.
- When the user presses Esc, the process group gets an interrupt signal and is killed 300 ms later. On Windows it is ended at once. The editor undoes the changes of the macro.
- End the program when standard input closes, because the editor has gone then. An interpreter in an endless loop does not notice that, so also check the process id now and then.
