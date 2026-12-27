; Runs the REAL MyShopRollbackReal macro (build/installer.nsh) against a test installation folder holding fake programs, in a private
; ProgramData and a private registry key (HKCU\Software\MyShopRollbackTest), and records what is left of the registration.
; makensis -DBUILD_DIR=<repo>\build -DINST=<folder> -DRESULT_FILE=<file> -DOUT_FILE=<exe> rollback-real.nsi
Unicode false
!include LogicLib.nsh
!define APP_EXECUTABLE_FILENAME "MyShop POS.exe"
!define UNINSTALL_FILENAME "Uninstall MyShop POS.exe"
!define UNINSTALL_REGISTRY_KEY "Software\MyShopRollbackTest\Uninstall"
!define INSTALL_REGISTRY_KEY "Software\MyShopRollbackTest\Install"
!define SHELL_CONTEXT HKCU
!macro _isUpdated _a _b _t _f
  StrCmp $R9 "true" `${_t}` `${_f}`
!macroend
!define isUpdated `"" isUpdated ""`
!include "${BUILD_DIR}\installer.nsh"
Name "RollbackReal"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
SilentInstall silent
Section
  StrCpy $msRc2 "fixture" ; installer.nsh declares it for customInstall, which this fixture does not expand
  StrCpy $INSTDIR "${INST}"
  WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "marker" "1"
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "marker" "1"
  !insertmacro MyShopRollbackReal
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "marker"
  FileOpen $1 "${RESULT_FILE}" w
  FileWrite $1 "REG=$0$\r$\n"
  FileClose $1
  DeleteRegKey HKCU "Software\MyShopRollbackTest"
SectionEnd
