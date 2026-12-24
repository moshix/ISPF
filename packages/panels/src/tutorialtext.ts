import { PICK } from '@ispf/core';

/**
 * One piece of a tutorial topic. `[[...]]` in a text or a description marks what the user
 * types or presses; it has the same color as the terms and stays on one line if it can.
 */
export type TutorialPart =
  | { readonly heading: string }
  | { readonly text: string }
  /** Something to be careful with. */
  | { readonly warning: string }
  | { readonly bullets: readonly string[] }
  /** What the user types, and what it does. Short ones with `grid` stand side by side. */
  | { readonly terms: readonly (readonly [term: string, description: string])[]; readonly grid?: boolean }
  /** Lines that are typed as they are, such as a program. */
  | { readonly example: readonly string[] };

export interface TutorialTopic {
  /** What the panels ask for with F1. */
  readonly id: string;
  /** What the user types to go there. It differs from `id` where that is a command of every panel. */
  readonly name: string;
  readonly title: string;
  readonly parts: readonly TutorialPart[];
}

/** The tutorial, shown with option T and F1. The place in this list is the number of a topic. */
export const TOPICS: readonly TutorialTopic[] = [
  {
    id: 'MENU', name: 'MENU', title: 'General use and function keys',
    parts: [
      { heading: 'Going to a panel' },
      { text: 'Type an option and press [[Enter]].' },
      { terms: [['=2', 'Goes to option 2 from any panel'], ['=X', 'Leaves the application']] },
      { heading: 'Function keys' },
      {
        grid: true,
        terms: [
          ['F1', 'Help'], ['F2', 'Split screen'], ['F3', 'End, save'], ['F4', 'Return'], ['F5', 'Repeat find'], ['F6', 'Repeat change'],
          ['F7', 'Up'], ['F8', 'Down'], ['F9', 'Swap screens'], ['F10', 'Left'], ['F11', 'Right'], ['F12', 'Retrieve'],
        ],
      },
      { text: '[[Shift+F1]] to [[Shift+F12]] are F13 to F24, which repeat F1 to F12.' },
      { text: 'In a terminal without Shift+F keys, press [[Esc]], then [[Shift]] and a number. If the terminal sends no F keys at all, press [[Esc]] and then a number.' },
      { heading: 'In this tutorial' },
      {
        terms: [
          ['Enter', 'Goes to the next page, and from the last page to the next topic'],
          ['F7 F8', 'One page up or down'],
          ['F1', 'List of topics. A number or a name, such as [[7]] or [[COMMANDS]], goes to a topic.'],
          ['F3', 'Goes back to where you came from'],
          ['FIND abc', 'Finds text in the topic. [[F5]] repeats it.'],
        ],
      },
    ],
  },
  {
    id: 'SETTINGS', name: 'SETTINGS', title: 'Settings',
    parts: [
      { heading: 'Option 0 has the settings' },
      {
        terms: [
          ['0.1 TERMINAL', 'Screen size, PF keys, command delimiter and Enter key'],
          ['0.3 PF KEYS', 'Commands of the function keys. [[KEYS]] also opens it.'],
          ['0.4 DISPLAY', 'Color theme, which the command [[THEME name]] also sets, and a calendar on the menus. [[F10]] and [[F11]] show the month before and after.'],
          ['0.6 SUBMIT', 'Where [[SUBMIT]] sends jobs: see the topic [[SUBMIT]]'],
          ['0.7 ENVIRON', 'Library folder, macro folders and REXX'],
          ['0.8 AI', 'OpenAI API key and model for the [[AI]] command'],
        ],
      },
      { heading: 'Fields of option 0.1' },
      {
        terms: [
          ['SCREEN SIZE', '[[ADAPT]] follows the window. [[24X80]] and others stay fixed, unless the window is smaller.'],
          ['ENTER KEY', '[[ISPF]] processes commands. [[LINE]] starts a new line in the data.'],
          ['CONFIRM LEAVE', 'For files with [[AUTOSAVE OFF]]: [[YES]] asks before you leave a changed file, and [[NO]] wants [[SAVE]] or [[CANCEL]] first.'],
        ],
      },
    ],
  },
  {
    id: 'ENTRY', name: 'ENTRY', title: 'Opening files',
    parts: [
      { heading: 'One file' },
      { text: 'Fill in PROJECT, GROUP, TYPE and MEMBER, or the path of any file.' },
      { text: '[[P53]] / [[WORK]] / [[JCL]] / [[TEST]] is the file P53/WORK/JCL/TEST in the library folder (option 0.7).' },
      { text: 'With several groups, the first one that has the member is used, and the member is saved to the first group.' },
      { heading: 'A list to choose from' },
      {
        terms: [
          ['Blank member', 'Shows a list'],
          ['AB* or A%C', 'A pattern as the member also shows a list'],
          ['Path of a folder', 'Also shows a list'],
        ],
      },
    ],
  },
  {
    id: 'LIST', name: 'LIST', title: 'Selection lists',
    parts: [
      { heading: 'In front of a name' },
      { text: 'Type a letter in front of a name and press [[Enter]]:' },
      { terms: [['S', 'Edit, or browse in a list that was opened with option 1'], ['E', 'Edit'], ['B or V', 'Browse'], ['R', 'Rename'], ['D', 'Delete'], ['J', 'Submit the file as a job: see the topic [[SUBMIT]]']] },
      { heading: 'On the command line' },
      {
        terms: [
          ['LOCATE name', 'Goes to a name'],
          ['SELECT name', 'Opens a file. A new name creates a file.'],
          ['REFRESH', 'Reads the list again'],
          ['UP  DOWN', 'Scroll the list'],
        ],
      },
    ],
  },
  {
    id: 'EDIT', name: 'EDIT', title: 'The editor',
    parts: [
      { heading: 'Typing' },
      { text: 'The left column takes line commands. [[Enter]] runs them.' },
      { text: 'Type in the data area at any time. [[Tab]] moves between fields.' },
      { text: '[[Cmd]] or [[Ctrl]] with [[Z]], [[X]], [[C]], [[V]] and [[A]] work as in other programs.' },
      { heading: 'Moving in the text' },
      {
        terms: [
          ['Ctrl+Left  Ctrl+Right', 'To the start of the previous or the next word'],
          ['Ctrl+0  Ctrl+$', 'To the first or the last character of the line'],
          ['Ctrl+G', 'To the first line; twice quickly, to the last line'],
          ['F10  F11', 'Shift the view left or right by half its width'],
        ],
      },
      { heading: 'Saving and leaving' },
      {
        terms: [
          ['F3', 'Saves the changes and leaves. [[CANCEL]] leaves without saving.'],
          ['SAVE', 'Saves and keeps editing'],
          ['SAVE;END', 'Saves and leaves at once'],
          ['Esc', 'Stops a running macro and undoes its changes'],
        ],
      },
      { heading: 'More topics about the editor' },
      { terms: [['LINECMDS', 'Line commands'], ['COMMANDS', 'Primary commands'], ['FIND', 'FIND and CHANGE'], ['COMPARE', 'Compare, move, number'], ['MACROS', 'REXX macros']] },
    ],
  },
  {
    id: 'LINECMDS', name: 'LINECMDS', title: 'Line commands',
    parts: [
      { text: 'Type them over the line numbers. [[n]] stands for a number. A doubled command, such as [[DD]], marks the first and the last line of a block.' },
      { heading: 'Lines' },
      {
        terms: [
          ['I  In', 'Insert lines'],
          ['D  Dn  DD', 'Delete'],
          ['R  Rn  RR', 'Repeat'],
          ['C  Cn  CC', 'Copy to [[A]], [[B]] or [[O]]'],
          ['M  Mn  MM', 'Move to [[A]], [[B]] or [[O]]'],
          ['A  B', 'After, before'],
          ['O  On  OO', 'Overlay blanks only'],
          ['AK  BK  OK  OOK', 'More destinations; a final [[A]], [[B]] or [[O]] comes after them'],
        ],
      },
      { heading: 'Hiding' },
      { terms: [['X  Xn  XX', 'Exclude (hide)'], ['F  L  S', 'Show first, last or least indented lines']] },
      { heading: 'Text' },
      {
        terms: [
          ['(  )  (( ))', 'Shift columns'],
          ['<  >  << >>', 'Shift a statement'],
          ['UC  UCC', 'Upper case'],
          ['LC  LCC', 'Lower case'],
          ['TF  TFn', 'Reflow a paragraph'],
          ['TS  TSn', 'Split the line at the cursor'],
          ['TE  TEn', 'Text entry: type freely, Enter flows the text into lines'],
          ['HX  HXn  HXX', 'Show lines in hexadecimal; type over the digits to change them'],
        ],
      },
      { heading: 'Labels and special lines' },
      {
        terms: [
          ['.ABC', 'Give a line a label'],
          ['BOUNDS', 'Show or change the columns that commands work in'],
          ['COLS', 'Show the column numbers'],
          ['MASK', 'Show or change the text that new lines start with'],
          ['TABS', 'Show or change the tab stops'],
          ['MD', 'Make a note line data'],
        ],
      },
      { heading: 'Picking lines' },
      {
        terms: [
          [`${PICK.line}  ${PICK.line}n  ${PICK.block}`, 'Pick lines for other commands; their numbers are marked'],
          ['RESET', 'On the command line: ends it'],
        ],
      },
      { text: `Several [[${PICK.line}]] and [[${PICK.block}]] with one [[Enter]] are picked together. The next ones replace them.` },
      { text: `Lines stay picked when you change, move or hide them. [[${PICK.line}]] and [[${PICK.block}]] change nothing and also work in browse.` },
    ],
  },
  {
    id: 'COMMANDS', name: 'COMMANDS', title: 'Primary commands',
    parts: [
      { heading: 'Finding and changing' },
      {
        terms: [
          ['FIND abc', 'Finds abc in any case. [[FIND Abc CAPS]] finds only Abc.'],
          ['FIND abc FUZZY', 'Finds similar text, also with typing mistakes'],
          ['CHANGE', 'Changes text. The topic [[FIND]] has more.'],
          ['LOCATE 120', 'Goes to a line. [[LOCATE .ABC]] goes to a label.'],
          ['UNDO  REDO', 'Take back a step, or do it again'],
        ],
      },
      { heading: 'Lines' },
      {
        terms: [
          ['EXCLUDE ALL', 'Hides all lines. [[EXCLUDE abc ALL]] hides those with abc.'],
          ['FLIP', 'Shows the hidden lines and hides the others'],
          ['RESET', 'Clears notes and flags, and shows hidden lines again'],
          ['DELETE ALL X', 'Deletes all hidden lines'],
          ['SORT', 'Sorts all lines. [[SORT 1 8 A 20 25 D]] sorts by columns 1 to 8 upward, then by 20 to 25 downward.'],
        ],
      },
      { heading: 'Picked lines' },
      { text: `Pick lines with the line commands [[${PICK.line}]] or [[${PICK.block}]]. [[CUT]], [[CREATE]], [[REPLACE]] and [[SORT]] use them when there are no marks and no labels.` },
      {
        terms: [
          [PICK.operand, `Limits [[FIND]] [[CHANGE]] [[EXCLUDE]] [[DELETE]] [[FLIP]] to the picked lines: [[DELETE ${PICK.operand}]], [[EXCLUDE ALL ${PICK.operand}]]`],
          [`CREATE '${PICK.operand}'`, 'In quotes it is the name of a file or clipboard'],
          [`RESET ${PICK.operand}`, 'Ends only the selection. [[RESET]] ends it too.'],
        ],
      },
      { heading: 'Clipboard and other files' },
      { text: 'Mark lines with the line commands [[C]] or [[M]], then:' },
      {
        terms: [
          ['CUT', 'Puts them on the clipboard'],
          ['CREATE name', 'Writes them to a new file'],
          ['REPLACE name', 'Writes them over a file'],
        ],
      },
      { text: 'Mark a line with [[A]] or [[B]], then:' },
      { terms: [['PASTE', 'Puts the clipboard after or before it'], ['COPY name', 'Puts the lines of a file there']] },
      { heading: 'Saving and leaving' },
      {
        terms: [
          ['SAVE', 'Saves. [[SAVE FORCE]] also does it when another program has changed the file.'],
          ['END  CANCEL', '[[END]] saves the changes and leaves. [[CANCEL]] drops them at once.'],
          ['RECOVER', 'Brings back unsaved changes after a crash. [[RECOVER DELETE]] deletes them.'],
          ['RECOVERY', '[[ON]] keeps a copy of unsaved changes for a crash. [[OFF]] does not.'],
          ['AUTOSAVE', '[[ON]]: END saves the changes. [[OFF]]: it asks first (see option 0.1).'],
        ],
      },
      { heading: 'Display' },
      {
        terms: [
          ['HI JCL', 'Colors: [[JCL]] [[REXX]] [[COBOL]] [[PLI]] [[C]] [[GO]] [[JS]] (Node.js) [[HTML]] [[BASH]] [[DIFF]]. [[HI]] is short for [[HILITE]].'],
          ['HI AUTO', 'Colors by file type. [[HI OFF]] turns them off.'],
          ['SHOWBLOCKS', 'Lines from the start to the end of each routine, DO, SELECT and IF THEN ELSE. Again turns them off.'],
          ['COLS', 'Shows the column numbers. Again turns them off.'],
          ['HEX', '[[ON]] shows the hexadecimal codes. [[OFF]] ends it.'],
          ['THEME name', '[[CLASSIC]] [[GREEN]] [[AMBER]] [[LIGHT]]'],
        ],
      },
      { heading: 'Settings of the file type' },
      {
        terms: [
          ['PROFILE', 'Shows them all. [[PROFILE INSERT OFF]]: typing replaces text. [[ON]] inserts it again.'],
          ['CAPS', '[[ON]] changes what you type to upper case'],
          ['BOUNDS 1 72', 'The columns that commands work in. [[BOUNDS]] alone means all.'],
          ['TABS', '[[ON]] uses the tab stops of the TABS line'],
          ['NULLS', 'Accepted, as in ISPF, but changes nothing here'],
        ],
      },
      { heading: 'More' },
      {
        terms: [
          ['AI', 'Questions to the AI: see the topic [[AI]]'],
          ['SUBMIT', 'Sends the JCL to a host: see the topic [[SUBMIT]]'],
          ['DEFINE', 'Gives a command another name, or turns it off'],
          ['BUILTIN', 'Runs the command after it, not a macro with its name'],
          [';', 'Separates commands on one line'],
          ['&', 'In front: keeps the command on the line'],
        ],
      },
    ],
  },
  {
    id: 'FIND', name: 'FIND', title: 'FIND and CHANGE',
    parts: [
      { heading: 'What to find' },
      {
        terms: [
          ['FIND abc', 'Upper and lower case are the same'],
          ["FIND 'two words'", 'Quotes keep blanks'],
          ["FIND C'Exact Case'", 'Upper and lower case must match'],
          ["FIND X'0D'", 'Hexadecimal codes'],
          ["FIND R'a+b'", 'Regular expression'],
          ["FIND P'###'", 'Picture: each character stands for a kind of character'],
        ],
      },
      { heading: 'Characters of a picture' },
      {
        grid: true,
        terms: [
          ['=', 'any'], ['#', 'digit'], ['-', 'not a digit'], ['@', 'letter'], ['<', 'lower case'], ['>', 'upper case'],
          ['$', 'special'], ['^', 'not blank'], ['.', 'control'],
        ],
      },
      { heading: 'Where to find it' },
      { text: 'Add these after the text:' },
      {
        terms: [
          ['NEXT  PREV', 'The next or the previous one'],
          ['FIRST  LAST  ALL', 'The first, the last or all'],
          ['WORD', 'Whole words'],
          ['PREFIX  SUFFIX', 'Only the start or only the end of a longer word'],
          ['X  NX', 'Hidden lines only, or visible lines only'],
          ['1 72', 'Columns'],
          ['.A .B', 'Two labels: only the lines between them'],
          [PICK.operand, `The picked lines only. [['${PICK.operand}']] finds the word.`],
        ],
      },
      { heading: 'Capital and small letters' },
      {
        terms: [
          ['CAPS', "Finds only the capital and small letters that you typed: [[FIND Abc CAPS]] is the same as [[FIND C'Abc']]"],
          ['NOCAPS', 'Finds any case, also for [[C]] [[X]] [[P]] and [[RC]] strings. A string without a type does so already.'],
        ],
      },
      { heading: 'Similar text' },
      {
        terms: [
          ['FUZZY', 'Finds similar text, with typing mistakes or other separators. [[FIND custmer FUZZY]] finds customer, and [[FIND customer_name FUZZY]] also finds customerName, CUSTOMER-NAME and "customer nmae".'],
        ],
      },
      { text: 'Strings of 1 or 2 letters must be right. 3 to 6 letters may have one mistake, 7 to 11 two, and more letters three. In 3 or 4 letters the first one must be right. With [[CAPS]], a letter in the other case is a mistake too.' },
      { text: '[[EXCLUDE ALL]], then [[FIND custmer FUZZY ALL]] shows similar lines.' },
      { text: '[[CHANGE]] does not take [[FUZZY]]: it could change other text.' },
      { text: 'Put the words [[CAPS]], [[NOCAPS]] and [[FUZZY]] in quotes to find them.' },
      { heading: 'Changing and repeating' },
      {
        terms: [
          ['CHANGE abc xyz ALL', 'Changes every abc to xyz'],
          ["CHANGE P'<' P'>' ALL", 'Makes lower case upper case'],
          ['F5', 'Repeats a find'],
          ['F6', 'Repeats a change'],
        ],
      },
    ],
  },
  {
    id: 'COMPARE', name: 'COMPARE', title: 'Compare, move, number',
    parts: [
      {
        terms: [
          ['EDIT name', 'Edits another file or member; F3 comes back. [[VIEW]] and [[BROWSE]] only show it. Without a name: the entry panel.'],
          ['MOVE name', 'Like [[COPY]]; the file is deleted when the data is saved with all of its lines'],
          ['COMPARE name', 'Compares with another file or member. Lines only here get labels .OAAAA; lines only there are information lines ==CHG> and ==MDL>, never saved.'],
          ['COMPARE *', 'Compares with the version last saved. [[COMPARE SESSION]] is the same.'],
          ['COMPARE name X 3', 'Also hides all lines except the differences and 3 lines around them.'],
          ['HIDE X', 'Removes the rows "n LINE(S) NOT DISPLAYED". [[RESET HIDE]] brings them back.'],
          ['NUMBER ON STD', 'Sequence numbers in the last 8 columns (fixed records) or the first 8 (others). COBOL: columns 1-6. Text there is never overwritten.'],
          ['RENUM', 'Numbers all lines again from 100 by 100'],
          ['UNNUMBER', 'Blanks the number fields and turns number mode off'],
          ['AUTONUM ON', 'In number mode, renumbers the lines when the data is saved'],
        ],
      },
    ],
  },
  {
    id: 'MACROS', name: 'MACROS', title: 'REXX and CLIST macros',
    parts: [
      { text: 'A macro is a REXX program in ~/.rexx or a CLIST in ~/.clist. Option 0.7 changes these folders. Type its name to run it.' },
      { text: 'Option 6 runs programs that are no macros, for example [[%HELLO MARY]]. Option E of the main menu is an example in CLIST.' },
      { heading: 'An example' },
      {
        example: [
          '/* REXX */',
          'address ISREDIT',
          "'MACRO (NAME)'",
          "'(LINE) = LINE .ZCSR'",
          "'LINE_AFTER .ZCSR = \"Hello' NAME'\"'",
        ],
      },
      { heading: 'Take care' },
      { warning: 'Macros can do all that you can do: run only ones you trust.' },
      { text: 'A CLIST never runs a command of your system, and neither does a REXX program that a CLIST starts.' },
      { heading: 'Panels' },
      { text: 'A macro shows a panel with [[ISPEXEC DISPLAY PANEL(name)]]. Panel files are in the panel folders of option 0.7, messages in their msgs folder. The fields are REXX variables; F3 gives return code 8.' },
      { text: 'A panel wider or longer than the window scrolls with [[F7]] [[F8]] [[F10]] [[F11]]. [[Escape]] stops the macro.' },
    ],
  },
  {
    id: 'UTILITIES', name: 'UTILITIES', title: 'Utilities',
    parts: [
      { heading: 'Option 3 has the utilities' },
      {
        terms: [
          ['1  LIBRARY', 'Rename or delete one file'],
          ['3  MOVE/COPY', 'Move or copy a file'],
          ['4  DSLIST', 'List a folder. A pattern at the end, such as [[/Users/me/*.bash]], lists only the matching names; % or ? is one character. With no match, EDIT opens it as a new file.'],
          ['12 SUPERCOMPARE', 'Compare two files or two folders: a listing or a patch file'],
          ['14 SEARCH-FOR', 'Find text in many files: see the topic [[SEARCH]]'],
        ],
      },
      { text: 'From any panel, [[=3.4]] goes to one of them at once.' },
      { heading: 'SUPERCOMPARE (option 3.12)' },
      { text: 'Compares NEW with OLD: two files, two members such as [[P53.WORK.JCL(TEST)]], or two folders with all the folders in them. A file and a folder mean the file of that name in the folder.' },
      {
        terms: [
          ['OUTPUT L', 'A listing: a summary, then each difference with its @@ line. Inserted lines are turquoise, deleted ones red.'],
          ['OUTPUT P', 'Writes a patch file that turns OLD into NEW exactly, byte for byte. An existing file is replaced only after [[YES]]; one in NEW or OLD only if it is a patch.'],
          ['PATCH FILE', 'Blank means the name of NEW with [[.patch]], in the current folder'],
          ['CONTEXT LINES', 'Equal lines around each difference, 0 to 99. Usual: 3.'],
          ['IGNORE CASE', '[[Y]] takes lines that differ only in case for equal. Only for the listing.'],
          ['IGNORE BLANKS', '[[Y]] takes lines that differ only in the number of blanks for equal, as [[diff -b]]. Only for the listing.'],
          ['EXCLUDE', 'Names of files and folders that are left out of folders, such as [[.git node_modules *.log]]'],
          ['EDIT  BROWSE', 'In the listing: open the file of the line with the cursor, at that line. On the command line, the top line counts.'],
          ['Esc', 'Stops a long compare'],
        ],
      },
      { heading: 'Applying a patch' },
      {
        terms: [
          ['patch -p1 < file', 'For folders: run it in a copy of OLD. [[git apply file]] does the same.'],
          ['patch old < file', 'For two files: names the file to change. Or [[git apply file]] in its folder. Both change OLD, whatever NEW is called.'],
        ],
      },
      { warning: 'Binary files are only named in a patch. Links are not followed and are left out. New or removed empty files need git apply or GNU patch.' },
    ],
  },
  {
    id: 'COMMAND', name: 'COMMAND', title: 'Operating system commands',
    parts: [
      { heading: 'Running a command' },
      { text: 'Option 6 runs a command of the operating system and shows its output on the same panel. Programs such as [[vi]] or [[top]] get the whole panel.' },
      {
        terms: [
          ['bash  zsh', 'These or another shell open a terminal to work in. [[exit]] ends it.'],
          ['%name', 'Runs a REXX program from a macro folder'],
          ['F7  F8', 'Scroll the output'],
          ['F12', 'Brings back earlier commands'],
        ],
      },
      { heading: 'While a command runs' },
      { text: 'All keys go to the command. Only [[F2]] and [[F9]] stay with the editor. The command goes on while you work in another screen.' },
      {
        terms: [
          ['Ctrl+C', 'Stops the command'],
          ['F2', 'Split'],
          ['F9', 'Swap'],
          ['SWAP LIST', 'To end a command that ignores Ctrl+C, press [[F2]] or [[F9]], enter [[SWAP LIST]] and type [[C]] in front of its screen'],
        ],
      },
    ],
  },
  {
    // Every panel has the command SPLIT, so that word cannot be the way to this topic.
    id: 'SPLIT', name: 'SCREENS', title: 'Several screens',
    parts: [
      { text: 'Several panels and edit sessions can be open at the same time.' },
      { heading: 'Opening a screen' },
      {
        terms: [
          ['F2 or SPLIT', 'Divides the window at the row of the cursor and opens a screen. Move the cursor with the arrows or a click. In the last row nothing happens. Press [[F2]] again to move the line.'],
          ['Up and Down', 'Take the cursor over the line into the other part. In a long file below the line, press [[Home]] first: Up scrolls the file to its top before it crosses.'],
          ['Low parts', 'A part with fewer than 4 rows shows only the top of its screen. [[F9]], or opening a panel in it, gives it the whole window.'],
          ['SPLIT NEW', 'Opens one more screen, up to 8'],
          ['ispf file1 file2', 'In the terminal, starts with two files, one above the other. [[ispf file +23]] shows line 23 and highlights it.'],
        ],
      },
      { heading: 'Going to a screen' },
      {
        terms: [
          ['F9 or SWAP', 'Goes to the other screen. A click does the same.'],
          ['SWAP NEXT', 'Goes to the next screen'],
          ['SWAP 3', 'Goes to screen 3'],
          ['SWAP LIST', 'Lists all screens: [[S]] goes to one, [[C]] stops the command that runs in it'],
        ],
      },
      { heading: 'Closing a screen' },
      { terms: [['=X', 'Closes this screen. It asks about changed files.']] },
    ],
  },
  {
    id: 'AI', name: 'AI', title: 'Questions to the AI',
    parts: [
      { heading: 'Asking' },
      {
        terms: [
          ['AI', 'In the editor: opens a panel for questions about the file'],
          ['AI question', 'Sends that question at once'],
        ],
      },
      { heading: 'What is sent' },
      { warning: 'Each question sends the whole text of the file, with unsaved changes, its name and the earlier conversation to OpenAI, which charges your account.' },
      { text: 'Nothing is sent before you enter a question.' },
      { heading: 'Only a part of the file' },
      { text: `Pick lines with [[${PICK.line}]] or [[${PICK.block}]] first, and [[AI]] sends only these, also hidden ones, and the name of the file. The panel shows how many.` },
      { text: 'Only these lines can be changed, and they stay picked after [[F5]]. The conversation from before the panel was opened is shown, but not sent.' },
      { text: 'When these lines are not as you last saw them, the question waits. The panel lists the lines, with [[*]] at each new or changed one. [[F8]] shows more. [[Enter]] sends only after all of these were on the screen.' },
      { text: 'For the whole file leave with [[F3]] and enter [[RESET]], then [[AI]].' },
      { warning: 'A question about the whole file later sends all of the conversation again.' },
      { heading: 'Changes to the file' },
      { text: 'Ask for a change, and the AI proposes one. The panel shows the lines that go with [[-]] and the new ones with [[+]]. In reverse color, a dot is a blank at the end, » a tab, and <U+00A0> a character without a form.' },
      {
        terms: [
          ['F5', 'Takes all of it into the code and goes back to the editor. The file is not saved, and [[UNDO]] takes it back.'],
          ['F3 or Esc', 'Does not accept it. Nothing changes in the file.'],
        ],
      },
      { text: 'A key that is held down does not count. To press the same key again, wait 3 seconds.' },
      { text: 'In a file that is open for browsing nothing can be taken.' },
      { heading: 'Keys' },
      {
        terms: [
          ['F7  F8', 'Scroll the conversation'],
          ['F12', 'Earlier questions'],
          ['Esc or F3', 'Cancel while it waits. [[F3]] then goes back to the editor.'],
        ],
      },
      { heading: 'Commands of the panel' },
      {
        terms: [
          ['CLEAR', 'Forgets the conversation of this file'],
          ['COPY', 'Copies the last answer to the clipboard'],
          ['SETTINGS', 'Opens option 0.8: your OpenAI API key and the model'],
        ],
      },
      { text: 'These commands work in both fields and are never sent.' },
      { heading: 'What is kept' },
      { text: 'The conversation of each file is kept on this computer until [[CLEAR]]. It has questions and answers, not the file itself, but answers can repeat parts of the file.' },
    ],
  },
  {
    id: 'SEARCH', name: 'SEARCH', title: 'Searching files (option 3.14)',
    parts: [
      { text: 'Option 3.14 finds text in the files of a folder and the folders in it. Blank fields set no limit. Without a search string it lists the files.' },
      { heading: 'Fields' },
      {
        terms: [
          ['FILE NAMES', 'Such as [[*.ts, *.js]]. [[*]] is any text, [[%]] is one character.'],
          ['EXCLUDE FILES', "Whole names of files and of folders: [[dist, *.min.js]]. Quotes keep a name with blanks together: [['my file.txt']]"],
          ['EXCLUDE TEXT', 'Leaves out the lines that also have this text'],
          ['CHANGED', 'Both days are included. [[28/June/2026]], [[2026/06/28]], or [[7D]] for the day 7 days ago'],
          ['SIZE', 'Bytes, or a number with [[K]], [[M]] or [[G]] such as [[1.5M]]'],
          ['EXACT CASE', '[[NO]] finds ABC and abc, as FIND does'],
        ],
      },
      { heading: 'The list of results' },
      {
        terms: [
          ['S or E', 'Edits the file at the line'],
          ['B', 'Browses it'],
          ['REFRESH', 'Searches again'],
          ['Esc', 'Stops a search'],
        ],
      },
      { text: 'At most 5000 lines are listed.' },
      { heading: 'Not searched' },
      { text: 'These are counted in the message of the result:' },
      {
        bullets: [
          'files over 20 MB, unless a SIZE field has a value',
          'files and folders that cannot be read, and binary files',
          'hidden folders (.git), node_modules and links to folders. To search one of them, enter it in FOLDER.',
        ],
      },
    ],
  },
  {
    id: 'LEAVE', name: 'LEAVE', title: 'Leaving a changed file',
    parts: [
      { text: 'You are leaving a file that has unsaved changes and AUTOSAVE OFF.' },
      { heading: 'Your answer' },
      {
        terms: [
          ['S', 'Saves the changes and leaves'],
          ['D', 'Leaves without saving'],
          ['F3', 'Goes back to editing, as does [[Enter]] without an answer'],
        ],
      },
      { warning: 'With [[D]] the changes are lost.' },
      { heading: 'Without this question' },
      { text: 'Option 0.1, CONFIRM LEAVE, turns this question off.' },
    ],
  },
  {
    id: 'SUBMIT', name: 'SUBMIT', title: 'Submitting jobs',
    parts: [
      { text: '[[SUBMIT]] (or [[SUB]]) in the editor sends the JCL to z/OS or to MVS 3.8 under Hercules. It sends the lines as they are now, also unsaved changes.' },
      {
        terms: [
          ['SUBMIT', 'Sends all data lines'],
          ['SUB .A .B', 'Sends the lines from label .A to label .B'],
          [`SUB ${PICK.operand}`, `Sends the picked lines. With lines picked by [[${PICK.line}]] or [[${PICK.block}]], SUBMIT alone sends them too.`],
        ],
      },
      { text: 'The first line must be a JOB statement. Lines longer than 80 columns, tabs and characters that are not ASCII are refused with their line number; nothing is sent then.' },
      { heading: 'Setting it up: option 0.6' },
      {
        terms: [
          ['0.6.1 FTP', 'z/OS: SYSTEM [[ZOS]], HOST, PORT 21, USER ID. SECURITY [[TLS]] or [[IMPLICIT]] encrypts; ACCEPT UNTRUSTED [[Y]] turns off all certificate checks, so anyone between you and the host can read the password.'],
          ['WAIT', 'z/OS: [[Y]] waits up to MAX WAIT seconds for the job, saves its output in OUTPUT FOLDER and shows it in browse'],
          ['MVS 3.8', 'SYSTEM [[MVS]], PORT 2121 for FTPD and READER DD, the DD of its internal reader. MVS 3.8 FTPD tells no job number and returns no output.'],
          ['0.6.2 READER', 'A Hercules socket card reader: HOST, PORT 3505. With a PRINTER FILE and WAIT [[Y]] the new output of the job is shown.'],
          ['METHOD', 'On the 0.6 menu: [[FTP]], [[READER]] or [[NONE]]'],
        ],
      },
      { heading: 'The password' },
      { text: 'The first FTP SUBMIT of a session asks for the password. It is kept in memory until you leave the editor, and never saved. A refused password is asked again.' },
      { text: 'Esc stops a SUBMIT that waits for the host.' },
    ],
  },
  {
    id: 'DTEST', name: 'DTEST', title: 'Dialog Test (option 7)',
    parts: [
      { text: 'Option 7 tests panels, messages, tables and programs one by one. Its variables and open tables stay until you leave it; those of the profile pool stay for ever.' },
      {
        terms: [
          ['1 FUNCTIONS', 'Runs a REXX program or a CLIST, or shows a selection panel. Fill in one of PANEL, CMD and PGM. NEWAPPL takes only the ID ISP, because there is one profile pool.'],
          ['2 PANELS', 'Shows a panel, a message or both. The panel comes again after [[Enter]], until you press [[F3]].'],
          ['3 VARIABLES', 'All variables. The pool is [[I]] function, [[S]] shared or [[P]] profile.'],
          ['4 TABLES', 'Shows and changes the rows of a table'],
          ['5 LOG', 'Shows the ISPF log'],
          ['6 SERVICES', 'Runs one service, such as [[VPUT (A) SHARED]] or [[TBOPEN MYTABLE]]'],
          ['7 TRACES', 'Writes service calls and variables to the log'],
          ['8 BREAKPOINTS', 'Stops a program at a service'],
        ],
      },
      { text: '[[=7.3]] goes to option 3 without leaving Dialog Test, and [[F4]] goes to its menu.' },
      { warning: 'You are asked to save changed tables when you leave Dialog Test. Recovery is for files only: when you close the window, the terminal is killed or the computer stops, table changes that are not saved are lost.' },
      { heading: 'Changing variables' },
      {
        terms: [
          ['I', 'Inserts a line'],
          ['D', 'Deletes a shared or profile variable. A function variable can only be cleared.'],
          ['F3', 'Stores all changes'],
          ['CANCEL', 'Drops them'],
          ['LOCATE AB', 'Goes to a variable; [[F5]] finds the next one'],
          ['SORT NAME', 'Sorts by name, also [[SORT VALUE]] or [[SORT]] for the pool'],
          ["X'0A'", 'A value in hexadecimal, for characters that cannot be shown'],
        ],
      },
      { text: 'The column A has [[N]] for a system variable, which cannot be changed, [[X]] or [[H]] for hexadecimal, and [[T]] for a value that is longer than its field can hold.' },
      { heading: 'At a breakpoint' },
      { text: 'The options work with the variables and tables of the program that waits. [[G]] lets it go on, and [[C]] ends it and Dialog Test.' },
      { heading: 'Passwords in the log' },
      { text: 'The log has [[********]] in place of what is in a hidden field, one with INTENS(NON). The editor knows such a field only when its panel is displayed. If a program uses the value before that, the trace shows it.' },
    ],
  },
];
