Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
Name "CloudWork Client ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\CloudWork"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\CloudWork.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!define Entry "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWork"
Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${STAGE}/*"
  ; Only obsolete 0.2.0 program files. Pairing and server data live outside the program directory.
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 clean_done
  IfFileExists "$INSTDIR\launcher.mjs" 0 clean_done
    Delete "$INSTDIR\hub.mjs"
    Delete "$INSTDIR\sessions.mjs"
    Delete "$INSTDIR\launcher.mjs"
    Delete "$INSTDIR\index.html"
    Delete "$INSTDIR\CloudWork.cmd"
    Delete "$INSTDIR\tray.mjs"
    Delete "$INSTDIR\update.mjs"
    Delete "$INSTDIR\desktop-check.mjs"
    Delete "$INSTDIR\device.mjs"
    Delete "$INSTDIR\policy.mjs"
    Delete "$INSTDIR\tasks.mjs"
    Delete "$INSTDIR\discovery.mjs"
    Delete "$INSTDIR\check-window.ps1"
    Delete "$INSTDIR\README.md"
  clean_done:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 done
  CreateShortcut "$SMPROGRAMS\CloudWork.lnk" "$INSTDIR\CloudWork.exe"
  WriteRegStr HKCU "${Entry}" "DisplayName" "CloudWork Client"
  WriteRegStr HKCU "${Entry}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${Entry}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${Entry}" "DisplayIcon" "$INSTDIR\CloudWork.exe"
  done:
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 files
  Delete "$SMPROGRAMS\CloudWork.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "CloudWork"
  DeleteRegKey HKCU "${Entry}"
  files:
  !include "${CLEANUP}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
