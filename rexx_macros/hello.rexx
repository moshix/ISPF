/* REXX - HELLO: shows the panel HELLO until F3 */
address ISPEXEC
do forever
  'DISPLAY PANEL(HELLO)'
  if rc = 8 then leave              /* F3 or END */
  say 'Hello' name
end
exit 0
