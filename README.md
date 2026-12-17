# ISPF Editor

Version 0.4

An editor for ordinary files on macOS, Linux and Windows that looks and works like the ISPF editor: the same panels, line commands, primary commands and REXX edit macros. It runs in a window or in a terminal. It needs no mainframe and no 3270 emulator.

![The primary option menu](docs/images/menu.png)

## Install

### Window version

Download the file for your system, or [build it](#build-it-yourself).

| System | File in `bin/` | How to install |
|---|---|---|
| macOS, Apple silicon | `ispf-editor-0.4.0-mac-arm64.dmg` | Open it and drag **ISPF Editor** to Applications |
| macOS, Intel | `ispf-editor-0.4.0-mac-x64.dmg` | The same |
| Linux, amd64 | `.deb`, `.AppImage` or `.tar.gz` | `sudo apt install ./<file>.deb`, or make the AppImage executable and start it |

There are no Windows packages at the moment.

This release is not signed, so macOS warns you the first time: open the app once, then choose **Open Anyway** in System Settings, Privacy & Security.

To update, quit the running editor first (Cmd+Q on macOS). macOS ends a program whose files are replaced while it runs.

### Terminal version

One file named `ispf`, which needs no Node.js on the computer. `./build_cmd.sh` builds it:

| File | System |
|---|---|
| `dist/ispf` | The computer you build on |
| `dist/linux-amd64/ispf` | Linux, amd64 |

Copy it to a folder in your `PATH`, and the `ispf` command works everywhere:

```sh
sudo cp dist/ispf /usr/local/bin/ispf
```

The file is about 120 MB, because it contains Node.js. On the first start it writes two small helper programs to its settings folder.

### REXX, for macros

Macros need [Regina REXX](https://regina-rexx.sourceforge.io), which is not included. The editor works without it.

| System | Install |
|---|---|
| macOS | `brew install regina-rexx` |
| Debian, Ubuntu | `sudo apt install libregina3` |
| Windows | The installer on the Regina site |

If Regina is in an unusual place, type the path of its library in option 0.7. You can also [use a different REXX](#use-a-different-rexx).

## Start

```sh
ispf                        # the primary option menu
ispf test.jcl               # straight into the editor
ispf 'P53.WORK.JCL(TEST)'   # a member of your library folder
ispf --window test.jcl      # in a window instead of the terminal
ispf --help                 # all options
```

Or click the **ISPF Editor** icon.

## Use

### Open a file

Option `2` shows the entry panel. Fill in the library fields, or type any file or folder under DATA SET NAME. A blank member, or a pattern such as `AB*`, shows a list.

![The edit entry panel](docs/images/entry.png)

`P53.WORK.JCL(TEST)` is the file `P53/WORK/JCL/TEST` in the library folder. That folder is `ispf-data` in your home folder unless you change it in option 0.7.

![A member list](docs/images/members.png)

Type a letter in front of a name and press Enter: `S` or `E` edits, `B` browses, `R` renames and `D` deletes.

### Edit

![The editor](docs/images/edit.png)

Type in the data area. Commands go on the command line or over the line numbers, and Enter runs them.

**Line commands**

| Command | What it does |
|---|---|
| `I` `I5` | Insert lines |
| `D` `D3` `DD` | Delete one line, three lines, or a block between two `DD` |
| `R` `RR` | Repeat |
| `C` `M` with `A`, `B` or `O` | Copy or move to after, before, or over a line. `CC` and `MM` mark blocks |
| `X` `XX`, then `F` `L` `S` | Hide lines, then show some of them again |
| `(` `)` `<` `>` | Shift text left and right |
| `UC` `LC` `TF` `TS` | Upper case, lower case, reflow a paragraph, split a line |
| `COLS` `BOUNDS` `TABS` `MASK` | Show a special line |
| `.ABC` | Give the line a label |

**Primary commands**

| Command | What it does |
|---|---|
| `FIND abc` | Find text. F5 repeats it |
| `CHANGE abc xyz ALL` | Change text. F6 repeats a single change |
| `EXCLUDE ALL`, then `FIND abc ALL` | Show only the lines that contain `abc` |
| `LOCATE 120` | Go to a line or label |
| `SORT 1 8` | Sort by columns |
| `CUT` `PASTE` `COPY` `CREATE` `REPLACE` | Work with the clipboard and other files |
| `UNDO` `REDO` | Take back a step, or do it again |
| `SAVE` `END` `CANCEL` | Save, leave, leave without saving. The last two ask first when the file has changes |
| `HI JCL` | Syntax colors, see below |
| `PROFILE INSERT OFF` | Typing replaces text instead of inserting it; `PROFILE INSERT ON` changes it back. Kept for this file type |
| `HEX` `CAPS` `PROFILE` | Hexadecimal, upper case, and all settings of this file type |

FIND and CHANGE also take pictures (`P'###'`), exact case (`C'Abc'`), hexadecimal (`X'0D'`), regular expressions (`R'a+b'`), column ranges and labels. The tutorial, option `T`, has the details.

### Several files at once

| Key or command | What it does |
|---|---|
| `F2` or `SPLIT` | Opens another screen. With the cursor in the middle, the window is divided there; near the top or bottom, each screen uses the whole window |
| `F9` or `SWAP` | Goes to the other screen. In a divided window a click does the same |
| `SPLIT NEW` | Opens one more screen, up to 8 |
| `SWAP LIST`, `SWAP 3` | Lists the screens, or goes to screen 3. In the list, `C` stops a command that does not react to Ctrl+C |
| `=X` | Closes this screen. A changed file is asked about first |

On a line with several commands, `SPLIT`, `SWAP` and `START` must be the last one.

### Syntax colors

The editor chooses the language from the file name or the first line. To choose it yourself, enter `HI` (short for `HILITE`) and a language:

| Command | Language |
|---|---|
| `HI JCL` | JCL |
| `HI REXX` | REXX |
| `HI COBOL` | COBOL |
| `HI PLI` or `HI PL/I` | PL/I |
| `HI C` | C and C++ |
| `HI GO` | Go |
| `HI JS` or `HI NODE` | JavaScript and TypeScript, for Node.js |
| `HI HTML` | HTML, with JavaScript and CSS inside it |
| `HI BASH` or `HI SH` | Shell scripts |
| `HI AUTO` | Choose by file again |
| `HI OFF` | No colors |

The editor remembers the choice for this file type. Lines of more than 10,000 characters have no colors.

### Keys

| Key | What it does |
|---|---|
| F1 | Help. After a message it explains the message |
| F3 | Leave. If the file has changes, type `S` to save them or `D` to drop them; F3 again goes back to editing |
| F5, F6 | Repeat FIND, repeat CHANGE |
| F7, F8, F10, F11 | Scroll up, down, left, right |
| F12 | Bring back the last command |
| Cmd or Ctrl with Z, X, C, V, A | Undo, cut, copy, paste, select all |
| Cmd + and Cmd − (macOS), Ctrl + and Ctrl − (Linux, Windows) | Larger and smaller text in the window; with 0, the normal size |
| Esc | Stop a running macro and undo its changes |

Function keys can be changed in option 0.3. Shift+F1 to Shift+F12 are F13 to F24. Where a terminal does not send them, press Esc and then Shift and a number. In a terminal, change the text size with the terminal's own keys.

### Commands and shells

Option `6` runs a command of your system and shows its output on the same panel; F7 and F8 scroll it. Enter `bash` or another shell to get a live terminal there, and leave it with `exit`. `%NAME` runs a REXX program.

### Screen size and colors

The panels follow the size of the window. For a fixed size such as 24 by 80, change SCREEN SIZE in option 0.1.

There are four color themes: `CLASSIC`, `GREEN`, `AMBER` and `LIGHT`. Choose one in option 0.4, or enter `THEME AMBER` on any command line.

| Classic | Green |
|---|---|
| ![Classic theme](docs/images/edit.png) | ![Green theme](docs/images/theme-green.png) |
| **Amber** | **Light** |
| ![Amber theme](docs/images/theme-amber.png) | ![Light theme](docs/images/theme-light.png) |

### REXX macros

A macro is a REXX program in a macro folder. Option 0.7 shows the folders. Type the macro's name on the command line to run it.

```rexx
/* REXX - COUNT: how many lines contain a word */
address ISREDIT
'MACRO (WORD)'
'FIND' word 'ALL'
'(HITS, LINES) = FIND_COUNTS'
say word 'is on' lines + 0 'lines'
```

The `macros` folder has examples. Macros can do everything that you can do on this computer, so run only ones you trust.

### Use a different REXX

Regina is the default, but the REXX engine can be replaced. Open option 0.7:

| Field | Value |
|---|---|
| REXX ENGINE | `REGINA`, or the full path of another engine program |
| REXX LIBRARY | For Regina, the path of its library if it is not found by itself. Another engine gets this text as its first argument |

Press Enter to save. The next macro uses the new engine, and `REGINA` switches back.

![Option 0.7](docs/images/environ.png)

An engine program is a small program that connects an interpreter to the editor. You cannot enter the path of an interpreter such as `/usr/bin/rexx` directly, because it does not know the editor's commands. Only the Regina engine is included in this release. For any other REXX, you or its supplier must write one:

1. Copy the sample engine, `examples/rexx-engine/engine.mjs`, or `native/regina-helper/helper.c` for an interpreter with the classic REXX SAA interface.
2. Put your interpreter in it. [Connecting another REXX](docs/rexx-engines.md) describes the messages between the editor and the engine.
3. Make the file executable, and enter its path as REXX ENGINE.

To see the mechanism work, enter the path of the sample engine itself. It runs on macOS and Linux with Node.js, and understands only host commands in quotes, SAY, PULL and EXIT.

## Your files

- A file that you do not change stays the same byte for byte, with its encoding, line endings and trailing blanks.
- Changes that you have not saved are kept in case of a crash. The editor offers them when you open the file again.
- If another program changed the file in the meantime, the editor tells you before it overwrites anything.

## Differences from ISPF

- In the editor, typing inserts text instead of replacing it; on the panels it replaces, as on z/OS. `PROFILE INSERT OFF` changes this for a file type, option 0.1 for all others, and the Insert key for the moment.
- Enter runs the commands on the screen, as in ISPF. Option 0.1 can make it start a new line instead.
- CAPS, NUMBER and STATS are off at first, because they would change ordinary source files. RECOVERY is on.
- A `;` inside quotes is text and does not separate commands.
- `END`, `RETURN`, `=X` and `CANCEL` ask before they leave a changed file. For the ISPF behavior, with AUTOSAVE, set CONFIRM LEAVE to NO in option 0.1. Macros are never asked.
- Files are UTF-8. Chinese, Japanese, Korean and emoji take two columns. A file that is not valid UTF-8 opens as Latin-1 and keeps its bytes. A tab shows as `»`.

## Not in this release

The line commands TE, HX, AK, BK and OK, COMPARE, HIDE, MOVE, line renumbering, SUBMIT, nested EDIT, and ISPEXEC panels in macros.

## Build it yourself

```sh
./build.sh              # macOS and Linux amd64
./build.sh linux        # or only mac or linux
./build_cmd.sh          # only the terminal version, into dist/
```

The window version goes to `bin/`. Both scripts need Node.js 22.12 or later and [zig](https://ziglang.org) (`brew install zig`), and `build_cmd.sh` also a C compiler. The macOS version can only be built on a Mac.

For development: `npm run check` runs the type check, lint and tests, and `npm run desktop` starts the window version from source.

### Publish a release

`./release.sh` creates a release on GitHub, with the version of `package.json` and the packages in `bin/`. It needs the [`gh`](https://cli.github.com) command, signed in, and all changes committed and pushed.

```sh
./release.sh --dry-run  # check everything, publish nothing
./release.sh --build    # build all packages, ask, then publish
./release.sh --draft    # a draft that only you can see
```
