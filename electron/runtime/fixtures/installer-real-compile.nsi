; Compile-only check of build/installer.nsh: the real macros (customInstall, customUnInstall) with the electron-builder
; symbols they use stubbed, so a syntax or macro error in the real installer script fails a unit test, not a physical PC.
; makensis -DBUILD_DIR=<repo>\build -DOUT_FILE=<exe> installer-real-compile.nsi
Unicode false
!include LogicLib.nsh
!define APP_EXECUTABLE_FILENAME "MyShop POS.exe"
!define UNINSTALL_FILENAME "Uninstall MyShop POS.exe"
!define UNINSTALL_REGISTRY_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MyShopPOS"
!define INSTALL_REGISTRY_KEY "Software\MyShopPOS"
!define SHELL_CONTEXT HKLM
!macro _isUpdated _a _b _t _f
  StrCmp $R9 "true" `${_t}` `${_f}`
!macroend
!define isUpdated `"" isUpdated ""`
!include "${BUILD_DIR}\installer.nsh"
Name "MyShopRealCompile"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
Section
  !insertmacro customInstall
SectionEnd
; electron-builder inserts these inside its own handleUninstallResult function (so they can Return); mirror that here.
Function testUnInstallCheck
  !insertmacro customUnInstallCheck
FunctionEnd
Function testUnInstallCheckCurrentUser
  !insertmacro customUnInstallCheckCurrentUser
FunctionEnd
Function .onInit
  !insertmacro customUnInstall
  Call testUnInstallCheck
  Call testUnInstallCheckCurrentUser
FunctionEnd
