; Test installer for build/provision-step.nsh: the real step macro with stub commands, run by installer.test.js with /S.
; Compiled with:  makensis /DBUILD_DIR=<repo>\build /DOUT_FILE=<exe> /DPROVISION_CMD=<cmd> /DVERIFY_CMD=<cmd> provision-step-test.nsi
Unicode false
!include LogicLib.nsh
!include "${BUILD_DIR}\provision-step.nsh"

Name "MyShopStepTest"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
InstallDir "$EXEDIR\target"
ShowInstDetails nevershow

!macro MyShopTestRollback
  !insertmacro MyShopLog "test rollback ran"
  FileOpen $R0 "$INSTDIR\rolled-back.marker" w
  FileClose $R0
!macroend

Section
  SetOutPath $INSTDIR
  FileOpen $R0 "$INSTDIR\files-installed.marker" w
  FileClose $R0
  ; 1.2.8: the prerequisite step runs first (only when the scenario defines PREREQ_CMD), exactly as customInstall in build/installer.nsh does.
  !ifdef PREREQ_CMD
    !insertmacro MyShopPrerequisiteOrFail '${PREREQ_CMD}' MyShopTestRollback
  !endif
  !insertmacro MyShopProvisionOrFail '${PROVISION_CMD}' '${VERIFY_CMD}' MyShopTestRollback
  FileOpen $R0 "$INSTDIR\success.marker" w
  FileClose $R0
SectionEnd
