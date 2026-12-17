; Offers the editor under "Open with" for its file types, without becoming the default program.
!macro ispfType EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "ISPFEditor.Source" ""
!macroend
!macro ispfTypeRemove EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "ISPFEditor.Source"
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\ISPFEditor.Source" "" "Source File"
  WriteRegStr SHELL_CONTEXT "Software\Classes\ISPFEditor.Source\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\ISPFEditor.Source\shell\open" "FriendlyAppName" "ISPF Editor"
  WriteRegStr SHELL_CONTEXT "Software\Classes\ISPFEditor.Source\shell\open\command" "" '"$appExe" "%1"'
  !insertmacro ispfType "jcl"
  !insertmacro ispfType "rexx"
  !insertmacro ispfType "rex"
  !insertmacro ispfType "exec"
  !insertmacro ispfType "cbl"
  !insertmacro ispfType "cob"
  !insertmacro ispfType "cpy"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\ISPFEditor.Source"
  !insertmacro ispfTypeRemove "jcl"
  !insertmacro ispfTypeRemove "rexx"
  !insertmacro ispfTypeRemove "rex"
  !insertmacro ispfTypeRemove "exec"
  !insertmacro ispfTypeRemove "cbl"
  !insertmacro ispfTypeRemove "cob"
  !insertmacro ispfTypeRemove "cpy"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
