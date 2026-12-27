; A stand-in for "MyShop POS.exe" (WHO=APP) and "Uninstall MyShop POS.exe" (WHO=UNINST) in the rollback tests. It does not do anything real:
; it appends "<WHO> <command line>" to the file named by MYSHOP_FAKE_LOG and exits with the code in MYSHOP_FAKE_RC_<WHO>. The fake uninstaller can
; also "remove" the program files (MYSHOP_FAKE_UNINST_REMOVES=1), like the real one.
; makensis -DWHO=APP -DOUT_FILE=<exe> fake-program.nsi
Unicode false
!include LogicLib.nsh
!include FileFunc.nsh
!insertmacro GetParameters
Name "FakeProgram"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
SilentInstall silent
Section
  ReadEnvStr $0 MYSHOP_FAKE_LOG
  ${GetParameters} $1
  FileOpen $2 $0 a
  FileSeek $2 0 END
  FileWrite $2 "${WHO} $1$\r$\n"
  FileClose $2
  !if "${WHO}" == "UNINST"
    ReadEnvStr $4 MYSHOP_FAKE_UNINST_REMOVES
    ${If} $4 == "1"
      SetOutPath $TEMP
      RMDir /r "$EXEDIR\resources"
      Delete "$EXEDIR\MyShop POS.exe"
    ${EndIf}
  !endif
  ReadEnvStr $3 MYSHOP_FAKE_RC_${WHO}
  ${If} $3 == ""
    StrCpy $3 0
  ${EndIf}
  SetErrorLevel $3
SectionEnd
