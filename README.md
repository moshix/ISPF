# ISPF Editor

Version 1.1

An editor for ordinary files on macOS and Linux that looks and works like the ISPF editor: the same panels, line commands, primary commands and REXX edit macros. It needs no mainframe and no 3270 emulator.

You can use it in two ways:

- **As a GUI application.** ISPF Editor opens in its own window. Start it from its icon, like any other program, or with `ispf --window file`. Cmd + and Cmd − (Ctrl on Linux) change the size of the text.
- **From the command line.** `ispf file` runs the editor inside the terminal window you are working in, also over ssh, in `screen` or `tmux`, and in a window of any size.

Both are complete programs: nothing else has to be installed. Only REXX macros need [Regina REXX](#rexx-for-macros).

What it has:

- The ISPF editor with its line commands (`I`, `D`, `C`/`M` with `A`/`B`/`O`, `X`, `TE`, `HX`, `TF`, …) and primary commands (`FIND`, `CHANGE`, `EXCLUDE`, `SORT`, `COMPARE`, `UNDO`, `NUMBER`, …), syntax colors for many languages, and block lines that connect the start and end of each block.
- Several files at once, one above the other, with `SPLIT` and `SWAP`, and `EDIT`, `VIEW` and `BROWSE` inside an edit session.
- Utilities: file lists with patterns such as `/Users/me/*.bash`, search across many files, and SUPERCOMPARE, which compares two files or folders and writes a patch file for `patch` or `git apply`.
- `SUBMIT` of JCL to z/OS by FTP, with the job output shown when it is done, or to MVS 3.8 under Hercules by FTP or its card reader.
- Edit macros and programs in REXX and CLIST, which can show their own ISPF panels and keep data in ISPF tables.
- Dialog Test (option 7): try panels, services and tables, trace a program, and stop it at breakpoints.
- A main menu that is an ordinary panel file, so you can change it.
- Questions to an AI about the lines you pick, with changes that go into the file only when you accept them.
- Any language that UTF-8 can write, four color themes, and a recovery copy of your changes.

![The primary option menu](docs/images/menu.png)

## Install

### Window version

Download the file for your system, or [build it](#build-it-yourself).

| System | File in `bin/` | How to install |
|---|---|---|
| macOS, Apple silicon | `ispf-editor-1.1.0-mac-arm64.dmg` | Open it and drag **ISPF Editor** to Applications |
| macOS, Intel | `ispf-editor-1.1.0-mac-x64.dmg` | The same |
| Linux, amd64 | `.deb`, `.AppImage` or `.tar.gz` | `sudo apt install ./<file>.deb`, or make the AppImage executable and start it |

There are no Windows packages at the moment.

This release is not signed, so macOS warns you the first time: open the app once, then choose **Open Anyway** in System Settings, Privacy & Security.

To update, quit the running editor first (Cmd+Q on macOS). macOS ends a program whose files are replaced while it runs.

### Terminal version

One file named `ispf`, which needs nothing else installed. Download the archive for your system from the [releases](../../releases), unpack it with `tar -xzf <file>` and copy `ispf` to a folder in your `PATH`:

| System | File |
|---|---|
| macOS, Apple silicon | `ispf-1.1.0-mac-arm64.tar.gz` |
| Linux, amd64 | `ispf-1.1.0-linux-amd64.tar.gz` |

If macOS refuses to start the downloaded file, run `xattr -d com.apple.quarantine ispf` once.

Or build it with `./build_cmd.sh`:

| File | System |
|---|---|
| `dist/ispf` | The computer you build on |
| `dist/linux-amd64/ispf` | Linux, amd64 |

Copy it to a folder in your `PATH`, and the `ispf` command works everywhere:

```sh
sudo cp dist/ispf /usr/local/bin/ispf
```

The file is about 120 MB, because it contains everything that it needs. On the first start it writes two small helper programs to its settings folder.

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
ispf pay.cob +23            # line 23 as the 10th line of the window, highlighted
ispf pay.cob rate.cob       # two files, one above the other
ispf 'P53.WORK.JCL(TEST)'   # a member of your library folder
ispf --window test.jcl      # in a window instead of the terminal
ispf --help                 # all options
```

| Option | What it does |
|---|---|
| `file +23` | Opens the file with line 23 as the 10th line of the window, or in the middle of a low window. The line is highlighted until the next Enter |
| `file +23:8` | The same, with the cursor in column 8 |
| `-g 23`, `--goto 23:8` | The same for the first file, in another spelling |
| `file1 file2` | Splits the window in the middle, with `file1` above and `file2` below. Each can have its own line: `ispf pay.cob +23 rate.cob +5` |
| `-b`, `--browse` | Opens the files read-only |
| `-w`, `--window` | Opens the desktop window instead, with one file at a time |
| `--wait` | With `--window`: waits until the file is closed |
| `--new-window` | With `--window`: always opens another window |
| `--` | Everything after it is a file name, also `+23` or `-b` |
| `--help`, `--version` | Shows all options, or the version |

With two files, F9 goes from one to the other. When you leave one, the other gets the whole window.

Or click the **ISPF Editor** icon.

## Use

### Open a file

Option `2` shows the entry panel. Fill in the library fields, or type any file or folder under DATA SET NAME. A blank member, or a pattern such as `AB*`, shows a list.

![The edit entry panel](docs/images/entry.png)

`P53.WORK.JCL(TEST)` is the file `P53/WORK/JCL/TEST` in the library folder. That folder is `ispf-data` in your home folder unless you change it in option 0.7.

![A member list](docs/images/members.png)

Type a letter in front of a name and press Enter: `S` or `E` edits, `B` browses, `R` renames and `D` deletes.

A folder path may end in a pattern: `/Users/me/*.bash` lists only the files and folders whose names match. `*` stands for any text and `%` or `?` for one character, in any case. This works in option 3.4, in the entry panels, on the command line (`ispf '/Users/me/*.bash'`, in quotes so the shell leaves the `*` alone) and with `EDIT` in the editor. Only the last part of the path can be a pattern. A file whose name really contains `*`, `%` or `?` opens as it is. When no name matches, option 3.4 says so, while `EDIT`, the entry panels and the command line open the path as a new file, so you can still create `100%.txt`.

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
| `AK` `BK` `OK` `OOK` | More places for one copy or move. The final `A`, `B` or `O` comes after all of them |
| `X` `XX`, then `F` `L` `S` | Hide lines, then show some of them again |
| `(` `)` `<` `>` | Shift text left and right |
| `UC` `LC` `TF` `TS` | Upper case, lower case, reflow a paragraph, split a line |
| `TE` `TE5` | Text entry: type freely in an open area, and Enter flows the text into lines |
| `HX` `HX5` `HXX` | Show lines in hexadecimal; `HX` again ends it. Typing over a digit changes the character |
| `P` `P5` `PP` | Pick a line, five lines, or a block between two `PP`, for the commands below. Their line numbers are marked. `RESET` ends it |
| `COLS` `BOUNDS` `TABS` `MASK` | Show a special line |
| `TAB n` | Tab stops every n columns, 1 to 8 (4 if not set); kept in the profile |
| `.ABC` | Give the line a label |

**Primary commands**

| Command | What it does |
|---|---|
| `FIND abc` | Find text. F5 repeats it |
| `FIND Abc CAPS` | Only `Abc`, with exactly these capital and small letters. `NOCAPS` finds any case |
| `FIND custmer FUZZY` | Similar text, also with typing mistakes: finds `customer` |
| `CHANGE abc xyz ALL` | Change text. F6 repeats a single change |
| `EXCLUDE ALL`, then `FIND abc ALL` | Show only the lines that contain `abc` |
| `LOCATE 120` | Go to a line or label |
| `SORT 1 8` | Sort by columns |
| `CUT` `PASTE` `COPY` `CREATE` `REPLACE` | Work with the clipboard and other files |
| `EDIT name` `VIEW name` `BROWSE name` | Open another file or member from the editor; F3 comes back. Without a name: the entry panel |
| `MOVE name` | Like `COPY`, and the other file is deleted when this one is saved with all of its lines unchanged |
| `COMPARE name` `COMPARE *` | Show the differences to another file, or to the version last saved |
| `HIDE X` | Remove the rows "n LINE(S) NOT DISPLAYED"; `RESET HIDE` brings them back |
| `NUMBER ON` `RENUM` `UNNUMBER` `AUTONUM ON` | Sequence numbers, see below |
| `FIND abc ALL PICKED` | Only in the picked lines. `PICKED` also works with `CHANGE`, `EXCLUDE`, `DELETE` and `FLIP` |
| `RESET PICKED` | End only the selection of picked lines |
| `UNDO` `REDO` | Take back a step, or do it again |
| `SAVE` `END` `CANCEL` | Save, save and leave, leave without saving |
| `HI JCL` | Syntax colors, see below |
| `PROFILE INSERT OFF` | Typing replaces text instead of inserting it; `PROFILE INSERT ON` changes it back. Kept for this file type |
| `HEX` `CAPS` `PROFILE` | Hexadecimal, upper case, and all settings of this file type |

Picking lines with `P` changes nothing in the file. All `P` and `PP` entered with one Enter are picked together, also with gaps between them; the next ones replace them. Lines that you add inside a picked block are picked too, but nothing between lines that you picked separately, and no line that UNDO brings back. `CUT`, `CREATE`, `REPLACE` and `SORT` use the picked lines when you give no labels and no `C` or `M` marks. `SORT` needs picked lines without gaps. With `BOUNDS` set, `SORT` refuses to sort picked lines together with others, because it would mix their text. Other commands work on the whole file unless you add `PICKED`. A macro uses the picked lines only with `PICKED`, and a plain `RESET` in a macro leaves your selection alone. A file or clipboard that is really called PICKED goes in quotes: `CREATE 'PICKED'`. `CUT`, `CREATE` and `REPLACE` refuse to write when no line is left, for example `CUT X` without hidden lines.

FIND ignores upper and lower case unless you add `CAPS`, which is the same as `C'Abc'`. `NOCAPS` ignores case for every type of string. Both also work with `CHANGE`, `EXCLUDE` and `SEEK`. `FUZZY` finds text that is similar: with missing, extra, wrong or swapped letters, and in other styles, so `customer_name` also finds `customerName`, `CUSTOMER-NAME` and `customer nmae`. Strings of 1 or 2 letters must be right, 3 to 6 letters may have one mistake, 7 to 11 two, and longer strings three. In strings of 3 or 4 letters the first letter must be right. The message shows what was found. `FUZZY` works with `FIND`, `SEEK` and `EXCLUDE`; `CHANGE` refuses it, because it could replace text that you did not mean. Put the words `CAPS`, `NOCAPS` and `FUZZY` in quotes to search for them.

`TE` opens the rest of the window below the line as an open area without line numbers; `TE5` opens five rows. Type as on a typewriter: the text wraps at the edge, and Enter flows it into lines between the bounds, like `TF`. Moving the cursor to a lower row starts a new line there, and an empty row starts a new paragraph. F7 and F8 scroll the area. Any other command, also F3 and RESET, first puts the text into the file, and `UNDO` removes it in one step.

`AK`, `BK` and `OK` (`OOK` for a block) mark further places for one `C`, `CC`, `M` or `MM`. The final `A`, `B` or `O` must come after all of them, and a move takes the lines away once. So `C` on a line, `AK` at line 10 and `A` at line 50 copy the line to both places.

`COMPARE name` compares the file with another file or member, and `COMPARE *` with the version last saved. Lines that are only in your file get the labels `.OAAAA`, `.OAAAB`, … and turn blue. Lines that are only in the other file appear as information lines: `==CHG>` for the old text of a changed line, and `==MDL>` for a line that is gone. Information lines are never saved. `MD` makes one a real line, `RESET` removes them, and `RESET LABEL` removes the labels. `COMPARE name X 3` also hides everything except the differences and 3 lines around them.

`NUMBER ON` puts sequence numbers in the lines: `STD` in the last 8 columns of files with fixed-length records, and in the first 8 columns of all others, `COBOL` in columns 1 to 6. In number mode, new lines get numbers when you press Enter. `RENUM` numbers all lines again from 100 by 100, `UNNUMBER` removes the numbers, and `AUTONUM ON` renumbers when you save. A command that would overwrite text in these columns changes nothing and names the line. Number mode is off unless you turn it on.

FIND and CHANGE also take pictures (`P'###'`), exact case (`C'Abc'`), hexadecimal (`X'0D'`), regular expressions (`R'a+b'`), column ranges and labels. The tutorial, option `T`, has the details. Type the number or the name of a topic; Enter goes on to the next page, and `FIND` searches the topic.

### Several files at once

| Key or command | What it does |
|---|---|
| `F2` or `SPLIT` | Opens another screen. Move the cursor to any row with the arrows or a click, and the window is divided at that row; the column does not matter. From the first row it is divided at the second, and in the last row nothing happens. Up and Down take the cursor over the line into the other part. In a long file below the line, press `Home` first: Up scrolls the file to its top before it crosses. A part with fewer than 4 rows shows only the top of its screen; `F9`, or opening a panel in it, gives it the whole window |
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
| `HI DIFF` or `HI PATCH` | Unified differences (patch files, the SUPERCOMPARE listing) |
| `HI AUTO` | Choose by file again |
| `HI OFF` | No colors |

The editor remembers the choice for this file type. Lines of more than 10,000 characters have no colors.

### Block lines

`SHOWBLOCKS` draws thin lines beside the text that connect the start of each function or block with its end, such as `DO` with `END`, `{` with `}` or `<ul>` with `</ul>`. A REXX routine is one block from its label to its last `RETURN` or `EXIT`. `IF`, `THEN` and `ELSE` are one block, also without `DO`, and `├` marks `ELSE` and `WHEN`. Enter it again to turn the lines off, or use `SHOWBLOCKS ON` and `SHOWBLOCKS OFF`.

```
000022│┌    if rc <> 0 then do
000023││      say 'Cannot read' dsn
000024││      return rc
000025││    end
000026│├    else if member.0 = 0 then
000027││      say 'Nothing to do'
000028│├    else do
000029││      call sort
000030││      say member.0 'members'
000031│└    end
```

It works for all languages of `HILITE`, also with the colors off, and the editor remembers it for this file type. The lines are only on the screen, never in the file. A block without an end has no line. Line numbers in columns 73 to 80 or at the start of the lines do not matter. There is one column for each level of the file, but at most a tenth of the window, so 40 columns show 4 levels, 80 show 8 and 180 show 18; a double line `║` marks where there are deeper blocks. While you type, the text moves sideways only when every block is complete; Enter and scrolling can change the number of columns too.

### Keys

| Key | What it does |
|---|---|
| F1 | Help for the panel. After a message it first explains the message. In the tutorial it shows the list of topics |
| F3 | Leave. If the file has changes, type `S` to save them or `D` to drop them; F3 again goes back to editing |
| F5, F6 | Repeat FIND, repeat CHANGE |
| F7, F8 | Scroll up, down |
| F10, F11 | Shift the view left, right by half its width. A number typed on the command line first scrolls that many columns |
| F12 | Bring back the last command |
| Arrows | Move the cursor to any row and column, also outside of the fields. Input fields are underlined; typing anywhere else only beeps |
| Tab, Shift+Tab | To the next, the previous input field |
| Ctrl+Left, Ctrl+Right | To the start of the previous, the next word of the line. On macOS also Option with the arrows, because macOS keeps Ctrl with the arrows for its spaces unless you turn that off in the keyboard settings |
| Ctrl+0, Ctrl+$ | To the first, the last character of the line |
| Ctrl+G | To the first line of the file; press it twice quickly for the last line |
| Cmd or Ctrl with Z, X, C, V, A | Undo, cut, copy, paste, select all. Ctrl+Z undoes on macOS too |
| Cmd + and Cmd − (macOS), Ctrl + and Ctrl − (Linux, Windows) | Larger and smaller text in the window; with 0, the normal size (on Linux and Windows the 0 of the keypad, because Ctrl+0 goes to the start of the line) |
| Esc | Stop a running macro and undo its changes |

Ctrl+0 and Ctrl+$ need a terminal that reports Ctrl with digits, such as kitty, WezTerm, Ghostty or iTerm2 with CSI u turned on; elsewhere Ctrl+4 goes to the last character too. Function keys can be changed in option 0.3. Shift+F1 to Shift+F12 are F13 to F24. Where a terminal does not send them, press Esc and then Shift and a number. In a terminal, change the text size with the terminal's own keys.

### Commands and shells

Option `6` runs a command of your system and shows its output on the same panel; F7 and F8 scroll it. Enter `bash` or another shell to get a live terminal there, and leave it with `exit`. `%NAME` runs a REXX program or a CLIST.

### Screen size and colors

The panels follow the size of the window, from 20 columns and 4 rows up to any size, and also in each part of a split screen that has at least 4 rows. In a narrow window, lists leave out the time first, then shorten the date and then leave out the size, until the longest name fits. A single very long name is cut instead; names and the word FOLDER always stay. Descriptions go below their fields, and labels get shorter. When a panel has more rows than the window, `MORE: +` is in the title and F7 and F8 scroll. F1 shows the full text of a message. For a fixed size such as 24 by 80, change SCREEN SIZE in option 0.1. When the window is smaller than that, the panels use the size of the window.

There are four color themes: `CLASSIC`, `GREEN`, `AMBER` and `LIGHT`. Choose one in option 0.4, or enter `THEME AMBER` on any command line.

`SHOW CALENDAR` in option 0.4 puts a calendar in the free area at the right of the primary option menu and the parameter menu. `F10` goes one month back and `F11` one month forward. A window without room for it shows the menu alone.

| Classic | Green |
|---|---|
| ![Classic theme](docs/images/edit.png) | ![Green theme](docs/images/theme-green.png) |
| **Amber** | **Light** |
| ![Amber theme](docs/images/theme-amber.png) | ![Light theme](docs/images/theme-light.png) |

### SUPERCOMPARE (option 3.12)

`=3.12` compares NEW with OLD: two files, two members such as `P53.WORK.JCL(TEST)`, or two folders with all the folders in them. A file and a folder mean the file of that name in the folder.

| Field | Meaning |
|---|---|
| NEW, OLD | The new and the old version |
| OUTPUT | `L` shows a listing (the default); `P` writes a patch file |
| PATCH FILE | Where the patch goes. Blank: the name of NEW with `.patch`, in the current folder. An existing file is replaced only after you type `YES`. A file in NEW or OLD is replaced only if it is a patch |
| CONTEXT LINES | Equal lines around each difference, 0 to 99 (default 3) |
| IGNORE CASE | `Y` takes lines that differ only in case for equal (listing only) |
| IGNORE BLANKS | `Y` takes lines that differ only in the number of blanks for equal, as `diff -b` (listing only) |
| EXCLUDE | Names of files and folders left out of folders, such as `.git node_modules *.log` |

The listing starts with a summary (files compared, changed, added and removed, lines inserted and deleted) followed by the differences in unified form: inserted lines turquoise, deleted lines red, file headers yellow. In the listing, `EDIT` or `BROWSE` opens the file of the line with the cursor, at that line; with the cursor on the command line, the top line counts. Esc stops a long compare.

The patch is a standard unified diff that turns OLD into NEW exactly, byte for byte, also with CRLF line ends, a missing newline at the end, or files that are not UTF-8. To apply it:

- folders: in a copy of OLD, `patch -p1 < file` or `git apply file`
- two files: `patch oldfile < file`, or `git apply file` in the folder of OLD. The patch names OLD on both sides, so it changes OLD even when NEW has another name; the listing shows both names.

Binary files are named in the patch but not changed by it. Links are not followed and are left out. New or removed empty files are created or deleted only by `git apply` and GNU patch; the `patch` of macOS leaves a removed file empty unless you add `-E`. With 0 context lines, `git apply` needs `--unidiff-zero`. A patch cannot ignore case or blanks, so for `P` both IGNORE fields must be `N`.

A file renamed only in case, or only from one form of accents to the other (NFC and NFD), comes out as removed and added. On the case-insensitive disk of macOS, `git apply` rejects such a patch ("already exists"), and the `patch` of macOS keeps the old spelling.

For file names with a quote, a backslash or a tab, the `patch` of macOS misapplies the patch without an error (it writes `Oops.rej`). Use `git apply` or GNU patch for those.

### Searching files

Option 3.14 finds text in a folder and the folders in it. You can limit the search to file names (`*.ts, *.js`), leave out files and whole folders (`dist, *.min.js`), leave out lines with another text, and set the days of the last change (`28/June/2026`, `2026/06/28`, or `7D` for 7 days ago) and the size (`500`, `10K`, `1.5M`, `2G`). Separate several names with commas, semicolons or blanks, and put a name with blanks in quotes. Upper and lower case are the same unless EXACT CASE is YES. Without a search string, the matching files are listed. S or E opens a file at the line, B browses it, REFRESH searches again, and Esc stops a search.

Hidden folders, `node_modules`, links to folders, binary files and, unless you set a size, files over 20 MB are not searched. The result says how many were skipped, and also how many could not be read. At most 5000 lines are listed. When nothing is found, F1 shows which filters were active and what was not searched.

### Submitting jobs

`SUBMIT` (or `SUB`) sends the JCL that you are editing to z/OS or to MVS 3.8 under Hercules. It sends the lines as they are now, including changes that are not saved. `SUB .A .B` sends a label range; with lines picked by `P` or `PP`, `SUBMIT` sends only those. The first line must be a `//name JOB` statement. Lines longer than 80 columns, tabs and characters that are not ASCII are refused with their line number, and nothing is sent. In a list of files, `J` submits a file.

Set it up in option 0.6 SUBMIT, then type the method (`FTP`, `READER` or `NONE`) in SUBMIT METHOD:

- **z/OS by FTP (0.6.1):** SYSTEM `ZOS`, HOST, PORT `21`, USER ID. SECURITY `TLS` (AUTH TLS) or `IMPLICIT` (port 990) encrypts the connection; ACCEPT UNTRUSTED `Y` turns off all certificate checks (chain and host name), so anyone between you and the host can read your password; use it only on a network you trust. With WAIT FOR OUTPUT `Y`, the editor waits up to MAX WAIT seconds for the job, saves all its spool files as `<job>.<jobid>.listing` in OUTPUT FOLDER (by default `listings` in the settings folder), shows the listing in browse, and gives RC, ABEND or JCL ERROR in the message. DELETE OUTPUT `Y` removes the job from the spool afterwards. JES INTERFACE LEVEL must match the host.
- **MVS 3.8 by FTP (0.6.1):** SYSTEM `MVS`, PORT `2121` for FTPD, and READER DD set to the internal reader DD in the FTPD procedure (`AAINTRDR` on MVS/CE). MVS 3.8 FTPD gives no job number and cannot return output.
- **Hercules card reader (0.6.2):** HOST `localhost` and PORT `3505`, the socket reader of your Hercules configuration. LINE END is `LF` or `CRLF`. With a PRINTER FILE (such as `prt00e.txt`) and WAIT FOR OUTPUT `Y`, the new output of the job is shown when it is printed.

The FTP password is asked the first time you submit in a session. It is kept in memory until you leave the editor and is never saved. A wrong password is asked for again. Esc stops a submit that is waiting for the host.

### Questions to the AI

`AI` in the editor opens a panel for questions about the file you are editing or browsing. `AI what does this program do?` sends the question at once.

First store your OpenAI API key in option 0.8 (`=0.8`), where you can also choose the model. The editor checks the key with OpenAI at once. A key that OpenAI refuses is not saved; if OpenAI cannot be reached, the key is saved and you are told that it was not checked. Without a stored key the editor uses `OPENAI_API_KEY`, if it is set. The key is kept in `~/.config/ispf/openapi.key`, which only you can read. You can also create that file yourself; it holds the key and nothing else.

**Without picked lines, each question sends the whole text of the file, with unsaved changes, its name and the earlier conversation about it to OpenAI**, which charges your account. Nothing is sent before you enter a question. The editor asks OpenAI not to store the answers (`store: false`); OpenAI can still keep logs for a limited time to detect abuse. Do not use it with secret files.

**To send only a part, pick lines first** with the line command `P`, or `PP` on the first and last line of a block. `AI` then sends only these lines, also hidden ones, and the name of the file, and the panel shows how many. The AI can change only these lines. They stay picked after F5, so you can go on with them. Earlier conversation is shown but not sent, because it can quote other lines. For the whole file leave with F3 and enter `RESET`, then `AI`; that sends the whole conversation again, also the questions about picked lines. The question is sent at once only if the picked lines are exactly as you last saw them. If you, a command, a macro or `UNDO` changed them, or if commands in front of `AI` changed the selection, as in `RESET;AI question`, nothing is sent yet: the question waits in the panel, which lists the picked lines with `*` at each new or changed one. New and changed lines are shown completely. F8 shows more, and Enter sends only after all of them were on the screen. If a macro ended your selection, the panel says that the whole file will be sent, and waits for Enter too. A picked line leaves the selection when a command such as `TF` puts only text of other lines into it.

Ask for a change, for example `AI rename the variable n to count`, and the AI proposes one. The panel shows the lines that go with `-` and the new ones with `+`. Marks in reverse color show what you could not see: a dot is a blank at the end of a line, `»` a tab, and `<U+00A0>` a character that is invisible or looks like another one. A warning appears when a proposal adds such characters where they are not usual.

- **F5** takes the whole proposal into the code and goes back to the editor at the first change. The file is not saved yet, and one `UNDO` takes it all back. If the warning or the new lines were not on the screen yet, F5 first shows them.
- **F3** or Esc does not accept it. The file stays as it is, and you can go on asking.

These keys work only after the proposal has been on the screen for a moment, so a key meant for something else does not decide. To press the same key again, wait 3 seconds or press another key first, such as F8: a key that is held down does not count. They work like this here even if you gave them other commands in option 0.3. A proposal is taken only if it fits the text exactly; otherwise nothing is changed and the panel tells you why. In a file that is open for browsing the AI cannot change anything. Look at each proposal before you take it: the AI can be wrong.

| In the AI panel | |
|---|---|
| F7, F8, Page Up, Page Down | Scroll the conversation or the proposal |
| Esc or F3 | Cancel while it waits. F3 then goes back to the editor |
| F12 | Bring back an earlier question |
| `CLEAR` | Forget the conversation about this file |
| `COPY` | Copy the last answer, with its proposed text, to the clipboard |
| `SETTINGS` | Open option 0.8 |

The commands work on the command line and in the question field, and are never sent. After an error your question comes back: press Enter to send it again, or type a new one over it.

Macros cannot use the `AI` command, and `DEFINE AI DISABLED` turns it off for an edit session. Everything after `AI` belongs to the question, also a `;`.

Each file has its own conversation, kept in `~/.config/ispf/context` until you enter `CLEAR`. It holds questions, answers and proposed changes, not the whole file, but these can repeat parts of it. With `ISPF_HOME` set, the key and the conversations are in that folder instead.

### REXX macros

A macro is a REXX program in `~/.rexx`, or a [CLIST](#clists) in `~/.clist`. Option 0.7 changes these folders. Type the macro's name on the command line to run it.

```rexx
/* REXX - COUNT: how many lines contain a word */
address ISREDIT
'MACRO (WORD)'
'FIND' word 'ALL'
'(HITS, LINES) = FIND_COUNTS'
say word 'is on' lines + 0 'lines'
```

### Example: a JOB card in front of the first line

This macro inserts a JOB card as lines 1 and 2 of the file. It is `rexx_macros/jobcard.rexx` in this project; copy it into a macro folder:

```rexx
/* REXX - JOBCARD: puts a JOB card in front of the first line   */
/* Use: JOBCARD [jobname [class]]                               */
address ISREDIT
'MACRO (JOBNAME CLASS)'
if jobname = '' then do                  /* the member name, or JOB1 */
  '(MEM) = MEMBER'
  jobname = word(mem 'JOB1', 1)
end
jobname = left(translate(jobname), 8)    /* upper case, at most 8 */
if class = '' then class = 'A'
class = translate(class)

'(LAST) = LINENUM .ZLAST'                /* 0 in an empty file */
if last > 0 then do
  '(FIRST) = LINE 1'
  if word(first, 2) = 'JOB' then do      /* there is one already */
    zedsmsg = 'JOB card exists'
    zedlmsg = 'Line 1 is already a JOB card:' strip(first)
    address ISPEXEC 'SETMSG MSG(ISRZ001)'
    exit 4
  end
end

card1 = '//'jobname 'JOB (ACCT),'''translate(userid())''',CLASS='class','
card2 = '//             MSGCLASS=X,NOTIFY=&SYSUID'
'LINE_AFTER 0 = (CARD2)'                 /* line 0 is above line 1 */
'LINE_AFTER 0 = (CARD1)'
'CURSOR = 1 1'
exit 0
```

Open a JCL file and enter on the command line:

```
JOBCARD PAYROLL
```

The file then starts with:

```
000001 //PAYROLL  JOB (ACCT),'USER01',CLASS=A,
000002 //             MSGCLASS=X,NOTIFY=&SYSUID
000003 //STEP1    EXEC PGM=IEFBR14
```

`JOBCARD PAYROLL B` sets `CLASS=B`. Without a job name, a member such as `P53.WORK.JCL(PAYROLL)` gives its own name, and any other file gets `JOB1`. The programmer name is your user ID. If line 1 is already a JOB card, the macro changes nothing and says `JOB card exists`. `UNDO` takes the two lines back in one step.

The `rexx_macros` folder of this project has examples: `count.rexx`, `box.rexx`, `jobcard.rexx` and `hello.rexx` with its panel. Copy them into a macro folder to use them. Macros can do everything that you can do on this computer, so run only ones you trust.

### Panels in macros

A macro can show its own panel with `ISPEXEC DISPLAY PANEL(name)`. Panels are files in a panel folder (option 0.7, PANEL FOLDERS; the default is `panels` in the ISPF home folder), written as in ISPF with `)ATTR`, `)BODY`, `)INIT`, `)PROC` and `)END`. Messages for `MSG(id)` and `SETMSG` are in the `msgs` folder of a panel folder. The fields are REXX variables in both directions. `DISPLAY` returns 0 after Enter and 8 after F3. `ADDPOP` and `REMPOP` show a panel as a pop-up window.

This example is in `rexx_macros`: the panel `rexx_macros/panels/HELLO`

```
)BODY
%--------------------------------  HELLO  --------------------------------
%COMMAND ===>_ZCMD
+
+Your name ===>_NAME                +
+
+Enter a name and press Enter. F3 ends.
)PROC
  VER (&NAME,NB)
)END
```

and the macro `rexx_macros/hello.rexx`:

```rexx
/* REXX - HELLO: shows the panel HELLO until F3 */
address ISPEXEC
do forever
  'DISPLAY PANEL(HELLO)'
  if rc = 8 then leave              /* F3 or END */
  say 'Hello' name
end
exit 0
```

Put the macro in a macro folder and the panel in a panel folder, then enter `HELLO`. Without a name the panel says `ENTER REQUIRED FIELD`. A panel that is wider or longer than the window scrolls with F7, F8, F10 and F11. Escape stops the macro. `)MODEL` and `TBDISPL` show the rows of a table. Not available yet: `)AREA`, `)HELP` and the `ISPEXEC EDIT`, `VIEW` and `BROWSE` services.

### CLISTs

A CLIST is a program in the command language of TSO/E. Put it in `~/.clist`, for example as `hello.clist`:

```
PROC 1 NAME
WRITE Hello &NAME, today is &SYSDATE
EXIT CODE(0)
```

| Where | How to start it |
|---|---|
| Option 6 | `%HELLO MARY` |
| Command line of the editor | `HELLO MARY` |
| Your own main menu | `8,'CMD(%HELLO MARY)'` |

- Option 0.7 has the folders: REXX FOLDERS, CLIST FOLDERS, PANEL FOLDERS and TABLE FOLDERS, each with several folders separated by commas. The REXX folders are searched first.
- CLISTs need no Regina. They can use `ISPEXEC` and `ISREDIT` like REXX programs.
- A CLIST never runs a command of your system, and neither does a REXX program that a CLIST starts. An unknown command gives return code 12.
- A CLIST that uses edit commands takes its parameters with `ISREDIT MACRO (NAME)` in place of `PROC 1 NAME`.
- For files there are `ALLOCATE`, `FREE`, `OPENFILE`, `GETFILE`, `PUTFILE`, `CLOSFILE`, `DELETE`, `RENAME` and `LISTDS`. `DELETE` asks before it deletes. `EXEC` starts another CLIST or REXX program.
- Escape stops a CLIST.

**Option `E` is an example:** a rolodex, written as a CLIST with panels and a table. `ADD` creates a card, `S` or `E` in front of a name opens it, `D` deletes it, and `LOCATE SMITH` finds it. The program is in `examples/rolodex`; copy it to start your own.

### Change the main menu

The main menu is the panel `ISP@PRIM`. The first row shows which file it comes from, or `(built-in)`.

1. Copy `packages/panels/panels/ISP@PRIM.panel` of this project into a panel folder. Keep the name.
2. Change the copy. The comments at its top explain how to add a program or a submenu.
3. Go back to the main menu.

If the copy has a mistake, you get the built-in menu and a message with the line number. `=X` works also when your menu has no option for it.

### Dialog Test (option 7)

| Option | What it does |
|---|---|
| 1 FUNCTIONS | Runs a REXX program or a CLIST, or shows a selection panel |
| 2 PANELS | Shows a panel or a message |
| 3 VARIABLES | Shows, adds, changes and deletes variables |
| 4 TABLES | Shows, adds, changes and deletes rows of a table |
| 5 LOG | Shows the ISPF log, with your traces |
| 6 DIALOG SERVICES | Runs one service, such as `VGET (X) SHARED` |
| 7 TRACES | Writes service calls and variables to the log |
| 8 BREAKPOINTS | Stops a program before or after a service |

At a breakpoint you can use all these options, then `G` goes on and `C` cancels the program. Variables and open tables of Dialog Test end with it; it asks first when a table has changes. A trace can contain what you type into a program, so look at the log before you give it to anybody. `T` explains the details.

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
- `NUMBER`, `RENUM` and `AUTONUM` refuse to write numbers over text, instead of overwriting it.
- `MOVE` deletes the other file only when this one is saved with all of its lines unchanged, so `UNDO` and `CANCEL` never lose it.
- `HX` and `HEX` show the code of each character, not its UTF-8 bytes.
- In `TE` the area grows while you type, and F7 and F8 scroll it.
- `VIEW` opens a file read-only, like `BROWSE`.
- A `;` inside quotes is text and does not separate commands.
- `END`, `RETURN` and `=X` save a changed file when its profile has `AUTOSAVE ON`, which is the default. With `AUTOSAVE OFF` they ask first; CONFIRM LEAVE in option 0.1 turns that question off. `CANCEL` drops the changes at once. Macros are never asked.
- Files are UTF-8. Chinese, Japanese, Korean and emoji take two columns. A file that is not valid UTF-8 opens as Latin-1 and keeps its bytes. A tab shows as blanks up to the next tab stop, every 4 columns unless `TAB n` sets another size. The tab stays a tab in the file. Column numbers in `BOUNDS`, `FIND` and `CHANGE` count characters, so a tab counts as one.

## Not in this release

The macro command `TENTER`.

## Build it yourself

```sh
./build.sh              # macOS and Linux amd64
./build.sh linux        # or only mac or linux
./build_cmd.sh          # only the terminal version, into dist/
```

The window version goes to `bin/`. Both scripts need Node.js 22.12 or later and [zig](https://ziglang.org) (`brew install zig`), and `build_cmd.sh` also a C compiler. The macOS version can only be built on a Mac.

For development: `npm run check` runs the type check, lint and tests, and `npm run desktop` starts the window version from source.

### Publish a release

`./release.sh` creates a release on GitHub, with the version of `package.json` the packages in `bin/`, and the terminal version for macOS and Linux amd64 from `dist/`. It needs the [`gh`](https://cli.github.com) command, signed in, and all changes committed and pushed.

```sh
./release.sh --dry-run  # check everything, publish nothing
./release.sh --build    # build all packages, ask, then publish
./release.sh --draft    # a draft that only you can see
```
