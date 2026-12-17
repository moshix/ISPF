/* REXX  COUNT string: says how often a string occurs */
address ISREDIT
'MACRO (STRING)'
if STRING = '' then do
  say 'Type COUNT and a string'
  exit 4
end
'SEEK ALL' STRING
'(HITS, LINES) = SEEK_COUNTS'
zedsmsg = HITS + 0 'found'
zedlmsg = STRING 'occurs' HITS + 0 'times on' LINES + 0 'lines'
address ISPEXEC 'SETMSG MSG(ISRZ000)'
