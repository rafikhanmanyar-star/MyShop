; MyShop POS installer: the "set this PC up" step with FATAL failure semantics.
;
; Why this file exists (physical release gate, 2026-10-12): the first version ran `MyShop POS.exe --provision` and, if it
; failed, only showed a message box. Setup then finished with exit code 0 and MyShop was registered as installed with no
; database service, no task and no runtime.json. A product installer must not do that.
;
; Contract of MyShopProvisionOrFail:
;   1. runs the provisioning command; then runs the verification command (the same check the owner runs later);
;   2. BOTH must return 0, otherwise the installation FAILED: a plain-language error is shown (never blocks a silent
;      install: /SD IDOK), the files just installed are rolled back (the shop data folder is always kept), the reason is
;      written to %ProgramData%\MyShop\logs\installer.log, and setup exits with a NON-ZERO code (2) in silent and
;      interactive mode alike;
;   3. every step is logged to installer.log with a time, so a failure that happens before the app can write its own
;      log (the exe never started) still leaves a record.
; Used by build/installer.nsh (real commands) and by electron/runtime/installer.test.js (stub commands, run with /S).

; electron-builder compiles this file twice: once for the installer and once for the uninstaller (BUILD_UNINSTALLER). The
; install-only variables must not exist in the second pass: makensis reports an unused variable as a warning and electron-builder
; treats every warning as an error (this broke the first 1.2.4-uat build).
!ifndef BUILD_UNINSTALLER
  Var msRc
  Var msRc2
  Var msPD
!endif

; Appends one timestamped line to %ProgramData%\MyShop\logs\installer.log. Preserves $R0-$R9.
!macro MyShopLog TEXT
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  ReadEnvStr $msPD PROGRAMDATA
  ${If} $msPD == ""
    StrCpy $msPD "C:\ProgramData"
  ${EndIf}
  CreateDirectory "$msPD\MyShop"
  CreateDirectory "$msPD\MyShop\logs"
  System::Alloc 16
  Pop $R0
  System::Call 'kernel32::GetLocalTime(i R0)'
  System::Call '*$R0(&i2 .R1, &i2 .R2, &i2, &i2 .R3, &i2 .R4, &i2 .R5, &i2 .R6)'
  System::Free $R0
  ; zero-padded: 12:03:29, never 12:3:29 (1.2.5 logs sorted and read wrongly)
  IntFmt $R2 "%02d" $R2
  IntFmt $R3 "%02d" $R3
  IntFmt $R4 "%02d" $R4
  IntFmt $R5 "%02d" $R5
  IntFmt $R6 "%02d" $R6
  FileOpen $R7 "$msPD\MyShop\logs\installer.log" a
  FileSeek $R7 0 END
  FileWrite $R7 "$R1-$R2-$R3 $R4:$R5:$R6 [installer] ${TEXT}$\r$\n"
  FileClose $R7
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; Time limits (milliseconds): a hung program must fail the installation, never wait for ever. nsExec returns "timeout".
!ifndef MYSHOP_PROVISION_TIMEOUT
  !define MYSHOP_PROVISION_TIMEOUT 900000
!endif
!ifndef MYSHOP_VERIFY_TIMEOUT
  !define MYSHOP_VERIFY_TIMEOUT 300000
!endif

!ifndef MYSHOP_PREREQ_TIMEOUT
  !define MYSHOP_PREREQ_TIMEOUT 1200000
!endif

; The Windows PREREQUISITE step: the Microsoft Visual C++ runtime that the bundled PostgreSQL needs (a clean PC does not have it; physical new-PC test,
; initdb.exe --version -> 0xC0000135). It runs BEFORE anything is provisioned, so a failure here leaves no cluster, no service, no secrets.
; PREREQ_CMD: complete command line (`MyShop POS.exe --prerequisites`). Its exit code: 0 = in place, go on; 3 = Windows must restart first;
; anything else (or "error"/"timeout") = failed. A failure is FATAL exactly like a provisioning failure: plain-language message (never blocks a silent
; install: /SD IDOK), rollback, installer.log, exit code 2. ROLLBACK_MACRO removes what this setup installed (never the shop data).
!macro MyShopPrerequisiteOrFail PREREQ_CMD ROLLBACK_MACRO
  ReadEnvStr $msPD PROGRAMDATA
  ${If} $msPD == ""
    StrCpy $msPD "C:\ProgramData"
  ${EndIf}
  !insertmacro MyShopLog "checking the Windows components MyShop needs (Microsoft Visual C++ runtime)"
  nsExec::ExecToLog /TIMEOUT=${MYSHOP_PREREQ_TIMEOUT} '${PREREQ_CMD}'
  Pop $msRc
  !insertmacro MyShopLog "prerequisite step finished with result: $msRc"
  ${If} $msRc != 0
    !insertmacro MyShopLog "FAILED: a required Windows component is not in place (result $msRc); nothing was provisioned"
    ${If} $msRc == 3
      !insertmacro MyShopLog "message shown: restart required"
      MessageBox MB_OK|MB_ICONSTOP "MyShop installed a Windows component it needs (Microsoft Visual C++ Runtime), but Windows must be RESTARTED before MyShop can be set up.$\r$\n$\r$\nMyShop was NOT installed. Please restart Windows, then run the MyShop setup again.$\r$\n$\r$\nDiagnostic information was saved in:$\r$\n$msPD\MyShop\logs" /SD IDOK
    ${Else}
      !insertmacro MyShopLog "message shown: prerequisite failed"
      MessageBox MB_OK|MB_ICONSTOP "MyShop could not install a Windows component it needs (Microsoft Visual C++ Runtime), so it was NOT installed.$\r$\n$\r$\nYour shop data (if any) was not touched.$\r$\n$\r$\nDiagnostic information was saved in:$\r$\n$msPD\MyShop\logs$\r$\nPlease send that folder for support." /SD IDOK
    ${EndIf}
    !insertmacro ${ROLLBACK_MACRO}
    !insertmacro MyShopLog "rolled back; setup is ending with an error (code 2)"
    SetErrorLevel 2
    Abort "MyShop could not install a Windows component it needs."
  ${EndIf}
  !insertmacro MyShopLog "the Windows components MyShop needs are in place"
!macroend

; PROVISION_CMD / VERIFY_CMD: complete command lines for nsExec. ROLLBACK_MACRO: name of a macro that removes what this
; setup installed (it must not remove the shop data).
!macro MyShopProvisionOrFail PROVISION_CMD VERIFY_CMD ROLLBACK_MACRO
  ReadEnvStr $msPD PROGRAMDATA
  ${If} $msPD == ""
    StrCpy $msPD "C:\ProgramData"
  ${EndIf}
  !insertmacro MyShopLog "setting up the local database and the MyShop service"
  nsExec::ExecToLog /TIMEOUT=${MYSHOP_PROVISION_TIMEOUT} '${PROVISION_CMD}'
  Pop $msRc
  !insertmacro MyShopLog "set-up finished with result: $msRc"
  StrCpy $msRc2 "not run"
  ${If} $msRc == 0
    !insertmacro MyShopLog "checking the installation (database, service, port, API)"
    nsExec::ExecToLog /TIMEOUT=${MYSHOP_VERIFY_TIMEOUT} '${VERIFY_CMD}'
    Pop $msRc2
    !insertmacro MyShopLog "installation check finished with result: $msRc2"
  ${EndIf}
  ${If} $msRc != 0
  ${OrIf} $msRc2 != 0
    !insertmacro MyShopLog "FAILED: set-up result $msRc, installation check result $msRc2"
    ; The message names only evidence that exists: the set-up log always does; the install-verify report only when the check
    ; actually ran (set-up result 0). The 1.2.4 dialog promised an install-verify folder after a set-up failure that never had one.
    ${If} $msRc == 0
      !insertmacro MyShopLog "message shown: diagnostics folder and installation check report"
      MessageBox MB_OK|MB_ICONSTOP "MyShop could not finish setting up on this computer, so it was NOT installed.$\r$\n$\r$\nYour shop data (if any) was not touched. If this was an upgrade, install the previous MyShop version again; a backup made just before the upgrade is in $msPD\MyShop\backups.$\r$\n$\r$\nDiagnostic information was saved in:$\r$\n$msPD\MyShop\logs$\r$\nThe installation check report is in its install-verify folder. Please send that folder for support." /SD IDOK
    ${Else}
      !insertmacro MyShopLog "message shown: diagnostics folder only (no installation check ran)"
      MessageBox MB_OK|MB_ICONSTOP "MyShop could not finish setting up on this computer, so it was NOT installed.$\r$\n$\r$\nYour shop data (if any) was not touched. If this was an upgrade, install the previous MyShop version again; a backup made just before the upgrade is in $msPD\MyShop\backups.$\r$\n$\r$\nDiagnostic information was saved in:$\r$\n$msPD\MyShop\logs$\r$\nPlease send that folder for support." /SD IDOK
    ${EndIf}
    !insertmacro ${ROLLBACK_MACRO}
    !insertmacro MyShopLog "rolled back; setup is ending with an error (code 2)"
    SetErrorLevel 2
    Abort "MyShop could not finish setting up on this computer."
  ${EndIf}
  !insertmacro MyShopLog "installation succeeded"
!macroend
