/* REXX  BOX: puts a comment box around the lines marked with Q or QQ */
address ISREDIT
'MACRO NOPROCESS'
'PROCESS RANGE Q'
if rc <> 0 then do
  zedsmsg = 'Mark lines with QQ'
  zedlmsg = 'Type Q or QQ in the line command area, then run BOX'
  address ISPEXEC 'SETMSG MSG(ISRZ001)'
  exit 0
end
'(FIRST) = LINENUM .ZFRANGE'
'(LAST) = LINENUM .ZLRANGE'
width = 0
do i = FIRST to LAST
  '(TEXT) = LINE' i
  width = max(width, length(strip(TEXT, 'T')))
end
do i = FIRST to LAST
  '(TEXT) = LINE' i
  NEW = '/*' left(TEXT, width) '*/'
  'LINE' i '= (NEW)'
end
EDGE = '/*'copies('*', width + 2)'*/'
'LINE_AFTER' LAST '= (EDGE)'
'LINE_BEFORE' FIRST '= (EDGE)'
