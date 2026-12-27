; MyShop POS (standalone: Simple / Network) — NSIS steps added to electron-builder's per-machine installer.
; WP-03 / WP-13 / simple-verify. The installer runs elevated (perMachine), so these commands run with administrator rights.
;   install   : MyShop POS.exe --provision        (ProgramData folders + permissions, PostgreSQL 18 cluster,
;                                                  service MyShopPostgres, database, secrets, API task; idempotent, keeps data)
;               MyShop POS.exe --verify --install-check   (the same "Verify Installation" the owner can run later: database,
;                                                  service, task, port, API answering). Both must succeed or the installation
;                                                  FAILS (non-zero exit code, files rolled back, data kept) — see provision-step.nsh.
;   upgrade   : the OLD version's uninstaller runs with --updated: verified pre-upgrade backup, then stop the API and
;               the service so files can be replaced. If the backup fails the upgrade stops before any file changes.
;   uninstall : remove the service; %ProgramData%\MyShop (data, backups, logs) is KEPT unless the owner says otherwise.
; Every step is logged to %ProgramData%\MyShop\logs\installer.log and provision.log.

!include "${__FILEDIR__}\provision-step.nsh"

; Rollback after a failed set-up: remove what this setup just installed (never the shop data), in this order:
;   1. the program's own cleanup (--remove-service): stop MyShop, stop the database service cleanly and WAIT until it and its programs
;      have really stopped, remove the service, the scheduled task and the firewall rule, end anything of this installation that keeps
;      installed files locked (its details go to provision.log);
;   2. the uninstaller;
;   3. if the uninstaller did not finish, remove the program files directly (only a recognisable MyShop program folder);
;   4. VERIFY, and say in installer.log exactly what remains. If program files remain, MyShop stays listed in Windows' Apps so it can
;      still be removed there. 1.2.5: the uninstaller returned -1 before doing any of this, and the failure was not explained.
!macro MyShopRollbackReal
  !insertmacro MyShopLog "rolling back: removing what this setup just installed (shop data is kept)"
  nsExec::ExecToLog /TIMEOUT=300000 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --remove-service'
  Pop $msRc
  !insertmacro MyShopLog "rollback step 1 (stop MyShop and the database service, remove service, task and firewall rule): result $msRc"
  nsExec::ExecToLog /TIMEOUT=300000 '"$INSTDIR\${UNINSTALL_FILENAME}" /allusers /S _?=$INSTDIR'
  Pop $msRc
  !insertmacro MyShopLog "rollback step 2 (uninstaller): result $msRc"
  Delete "$SMPROGRAMS\Verify MyShop Installation.lnk"
  Delete "$SMPROGRAMS\Verify MyShop Installation (before restart).lnk"
  ; Whatever the uninstaller reported, program files that are still there are removed directly - but only in a recognisable MyShop
  ; program folder (its program or its app package is present), never in a folder that merely happens to be $INSTDIR.
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
    !insertmacro MyShopLog "the uninstaller left program files behind (result $msRc): removing them directly (shop data is not in this folder)"
    SetOutPath $TEMP
    RMDir /r "$INSTDIR"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIf} ${FileExists} "$INSTDIR\resources\*.*"
    !insertmacro MyShopLog "ROLLBACK INCOMPLETE: program files remain in $INSTDIR; MyShop stays listed in Apps and can be uninstalled there. Shop data in $msPD\MyShop was not touched"
  ${Else}
    Delete "$INSTDIR\${UNINSTALL_FILENAME}"
    RMDir "$INSTDIR"
    DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
    DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
    !insertmacro MyShopLog "rollback verified: the program files are gone; shop data in $msPD\MyShop was kept"
  ${EndIf}
!macroend

; electron-builder runs the OLD version's uninstaller before an upgrade (up to 5 tries) and then, by default, shows a
; dialog with no silent default when it failed — which made `Setup /S` wait for a person. These two macros replace that
; handler: log, set the exit code (3 = the pre-upgrade backup failed, nothing was changed; 2 = anything else) and quit.
; "The old uninstaller could not even be started" keeps the previous behaviour (carry on with the new install).
!macro customUnInstallCheck
  IfErrors myshopUnAllNoStart myshopUnAllStarted
  myshopUnAllNoStart:
    !insertmacro MyShopLog "the previous version's uninstaller could not be started; continuing with the new installation"
    Return
  myshopUnAllStarted:
  ${If} $R0 != 0
    !insertmacro MyShopLog "the previous version could not be removed (result $R0): the upgrade is stopped and nothing was changed"
    ${If} $R0 == 3
      SetErrorLevel 3
    ${Else}
      SetErrorLevel 2
    ${EndIf}
    Quit
  ${EndIf}
!macroend
!macro customUnInstallCheckCurrentUser
  IfErrors myshopUnUserNoStart myshopUnUserStarted
  myshopUnUserNoStart:
    !insertmacro MyShopLog "an older per-user MyShop uninstaller could not be started; continuing"
    Return
  myshopUnUserStarted:
  ${If} $R0 != 0
    !insertmacro MyShopLog "an older per-user MyShop could not be removed (result $R0): the installation is stopped and nothing was changed"
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customInstall
  DetailPrint "Checking the Windows components MyShop needs..."
  !insertmacro MyShopPrerequisiteOrFail '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --prerequisites' MyShopRollbackReal
  DetailPrint "Setting up the MyShop database on this computer..."
  !insertmacro MyShopProvisionOrFail '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --provision' '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --verify --install-check --out "$msPD\MyShop\logs\install-verify"' MyShopRollbackReal
  ; Start Menu: one entry that runs every technical check and shows PASS / PASS WITH ISSUES / FAIL.
  CreateShortCut "$SMPROGRAMS\Verify MyShop Installation.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--verify --open"
  ; Restart test: run this, restart Windows, then run "Verify MyShop Installation" again -> "Restart recovery: PASS".
  CreateShortCut "$SMPROGRAMS\Verify MyShop Installation (before restart).lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--verify --open --before-reboot"
!macroend

!macro customUnInstall
  ${if} ${isUpdated}
    DetailPrint "Backing up the shop database before the upgrade..."
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --backup-now --reason=pre-upgrade'
    Pop $0
    ${if} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "The upgrade was stopped because MyShop could not make its pre-upgrade backup (code $0). Nothing was changed.$\r$\n$\r$\nDetails: %ProgramData%\MyShop\logs\provision.log" /SD IDOK
      SetErrorLevel 3
      Quit
    ${endif}
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --stop-service'
    Pop $0
  ${else}
    DetailPrint "Removing the MyShop database service (shop data is kept)..."
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --remove-service'
    Pop $0
    Delete "$SMPROGRAMS\Verify MyShop Installation.lnk"
    Delete "$SMPROGRAMS\Verify MyShop Installation (before restart).lnk"
    ReadEnvStr $1 PROGRAMDATA
    ${if} ${FileExists} "$1\MyShop\*.*"
      ; Default and silent answer: No (keep everything).
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Also delete ALL shop data on this computer?$\r$\n$\r$\nThis removes the database (items, sales, customers, khata), the backups and the logs in $1\MyShop. It cannot be undone.$\r$\n$\r$\nChoose No to keep the data; installing MyShop POS again will use it." /SD IDNO IDYES myshopDeleteData
      Goto myshopKeepData
      myshopDeleteData:
        RMDir /r "$1\MyShop"
      myshopKeepData:
    ${endif}
  ${endif}
!macroend
