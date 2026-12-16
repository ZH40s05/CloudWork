Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
Name "CloudWork ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\CloudWork"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\CloudWork.cmd"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!define Entry "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWork"
Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${STAGE}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 done
  CreateShortcut "$SMPROGRAMS\CloudWork.lnk" "$INSTDIR\CloudWork.cmd" "" "$INSTDIR\node.exe"
  WriteRegStr HKCU "${Entry}" "DisplayName" "CloudWork"
  WriteRegStr HKCU "${Entry}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${Entry}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${Entry}" "DisplayIcon" "$INSTDIR\node.exe"
  done:
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 files
  Delete "$SMPROGRAMS\CloudWork.lnk"
  DeleteRegKey HKCU "${Entry}"
  files:
  !include "${CLEANUP}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
