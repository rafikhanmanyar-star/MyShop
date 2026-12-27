; The SECOND compile pass of electron-builder's installer: the uninstaller (BUILD_UNINSTALLER is defined, customInstall is not used).
; makensis warns about any variable that pass declares but never uses and electron-builder turns every warning into a build
; failure; the first 1.2.4-uat build died exactly like that. The test compiles this file and requires "no warnings".
; makensis -DBUILD_DIR=<repo>\build -DOUT_FILE=<exe> installer-real-uninstaller-pass.nsi
Unicode false
!define BUILD_UNINSTALLER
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
Name "MyShopUninstallerPass"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
Section
  !insertmacro customUnInstall
SectionEnd
