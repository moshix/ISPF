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
