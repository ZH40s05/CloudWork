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
AllowSkipFiles off
Var RestartTray
Var ExtractLock
!define Entry "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWork"
Var Previous
!define RunKey "Software\Microsoft\Windows\CurrentVersion\Run"

; GuardUpdate owns Guard across directory moves. Its child setup still takes
; Extract, which also keeps the tray out until all files are closed.
!macro LockProgram operation
  SetShellVarContext current
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\CloudWork" 0 foreign
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\CloudWork.Extract") p .r0 ?e'
  Pop $1
  StrCpy $ExtractLock $0
  StrCmp $0 0 busy
  StrCmp $1 183 busy
  !if "${operation}" == "install"
    ReadEnvStr $0 CW_GUARDED_SETUP
    StrCmp $0 1 locked
  !endif
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\CloudWork.Guard") p .r0 ?e'
  Pop $1
  StrCmp $0 0 0 busy
  StrCmp $1 2 locked busy ; ERROR_FILE_NOT_FOUND
  busy:
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "安装、升级或卸载正在进行，或程序仍被占用。请稍后再试。" /SD IDOK
    Abort
  foreign:
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "无法确认这是当前用户的 CloudWork 安装目录。请先检查目录和卸载记录。" /SD IDOK
    Abort
  locked:
  ; A guarded update may already have moved the old directory out of the way.
  ReadRegStr $0 HKCU "${Entry}" "UninstallString"
  StrCmp $0 "" +2
    StrCmp $0 '"$INSTDIR\Uninstall.exe"' 0 foreign
  !if "${operation}" == "install"
    CreateDirectory "$LOCALAPPDATA\Programs"
  !endif
  System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\Programs") i .r0'
  IntOp $0 $0 & 0x400
  StrCmp $0 0 0 foreign
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  StrCpy $RestartTray 0
!macroend

!macro PrepareExisting
  ReadRegStr $0 HKCU "${Entry}" "UninstallString"
  StrCmp $0 '"$INSTDIR\Uninstall.exe"' 0 foreign
  IfFileExists "$INSTDIR\Uninstall.exe" 0 foreign
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i .r0'
  IntOp $0 $0 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  StrCmp $0 0 0 foreign
  ; Use our own preflight, never launch an executable from the old directory.
  File /oname=PrepareUpgrade.exe "${STAGE}/CloudWork.exe"
  DetailPrint "正在退出旧版 CloudWork 并等待文件释放…"
  ClearErrors
  ExecWait '"$PLUGINSDIR\PrepareUpgrade.exe" --prepare-upgrade' $RestartTray
  IfErrors busy
  StrCmp $RestartTray 0 prepared
  StrCmp $RestartTray 10 prepared
  StrCmp $RestartTray 11 prepared
  Goto busy
  prepared:
!macroend

Section
  !insertmacro LockProgram install
  ; Expand and close the whole payload before touching a live installation.
  ; No service or driver actions. Rename is deliberately same-volume only.
  StrCpy $Previous ""
  ClearErrors
  SetOutPath "$PLUGINSDIR\payload"
  File /r "${STAGE}/*"
  WriteUninstaller "$PLUGINSDIR\payload\Uninstall.exe"
  SetOutPath "$PLUGINSDIR"
  IfErrors incomplete
  IfFileExists "$INSTDIR\*.*" 0 publish
  !insertmacro PrepareExisting
  ; Keep unknown legacy files intact. Never prune manual backups as verified updates.
  ClearErrors
  IfFileExists "$PLUGINSDIR\payload\development-public.pem" cert_done
  IfFileExists "$INSTDIR\development-public.pem" 0 cert_done
  CopyFiles /SILENT /FILESONLY "$INSTDIR\development-public.pem" "$PLUGINSDIR\payload"
  cert_done:
  CreateDirectory "$LOCALAPPDATA\CloudWork\backups"
  GetTempFileName $0 "$LOCALAPPDATA\CloudWork\backups"
  IfErrors incomplete
  StrCpy $Previous "$0.previous"
  Delete "$0"
  IfErrors incomplete
  Rename "$INSTDIR" "$Previous"
  IfErrors incomplete
  DetailPrint "旧版已备份至 $Previous"
  publish:
  ClearErrors
  Rename "$PLUGINSDIR\payload" "$INSTDIR"
  IfErrors 0 register
  StrCmp $Previous "" incomplete
  Rename "$Previous" "$INSTDIR"
  Goto incomplete
  register:
  ClearErrors
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\CloudWork.lnk" "$INSTDIR\CloudWork.exe"
  WriteRegStr HKCU "${Entry}" "DisplayName" "CloudWork Client"
  WriteRegStr HKCU "${Entry}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${Entry}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${Entry}" "DisplayIcon" "$INSTDIR\CloudWork.exe"
  IfErrors incomplete
  Goto done
  incomplete:
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "安装未完成。请检查磁盘空间、临时目录所在卷及文件占用。如旧版已移出，备份位置：$Previous" /SD IDOK
    Abort
  done:
  System::Call 'kernel32::CloseHandle(p $ExtractLock)'
  SetErrorLevel 0
  StrCmp $RestartTray 11 0 +3
    Exec '"$INSTDIR\CloudWork.exe" --connect-cua'
    Goto restored
  StrCmp $RestartTray 10 0 restored
    IfSilent 0 +3
      Exec '"$INSTDIR\CloudWork.exe" --tray'
      Goto restored
    Exec '"$INSTDIR\CloudWork.exe"'
  restored:
SectionEnd

; Never traverse links into unrelated directories during manifest cleanup.
Function un.CheckTree
  Exch $0
  Push $1
  Push $2
  Push $3
  ClearErrors
  FindFirst $1 $2 "$0\*.*"
  IfErrors unsafe
  next:
    StrCmp $2 "" done
    StrCmp $2 "." advance
    StrCmp $2 ".." advance
    System::Call 'kernel32::GetFileAttributesW(w "$0\$2") i .r3'
    IntOp $3 $3 & 0x410
    StrCmp $3 0 advance
    IntCmp $3 0x10 recurse
  unsafe:
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "程序目录包含链接或无法检查的文件，已停止卸载。" /SD IDOK
    Abort
  recurse:
    Push "$0\$2"
    Call un.CheckTree
  advance:
    FindNext $1 $2
    Goto next
  done:
  FindClose $1
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Section "Uninstall"
  !insertmacro LockProgram uninstall
  !insertmacro PrepareExisting
  Push "$INSTDIR"
  Call un.CheckTree
  ; Generated only from this payload. Non-empty directories are retained.
  ClearErrors
  !include "${CLEANUP}"
  IfFileExists "$INSTDIR\CloudWork.exe" busy
  IfFileExists "$INSTDIR\node.exe" busy
  ReadRegStr $0 HKCU "${RunKey}" "CloudWork"
  StrCmp $0 '"$INSTDIR\CloudWork.exe" --connect-cua' 0 +2
    DeleteRegValue HKCU "${RunKey}" "CloudWork"
  Delete "$SMPROGRAMS\CloudWork.lnk"
  DeleteRegKey HKCU "${Entry}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  System::Call 'kernel32::CloseHandle(p $ExtractLock)'
  SetErrorLevel 0
SectionEnd
