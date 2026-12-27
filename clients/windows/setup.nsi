Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!ifdef CLOUDWORK_DEV
  !define App "CloudWorkDev"
  !define Shortcut "CloudWork Dev"
  !define Label "CloudWork Dev"
!else
  !define App "CloudWork"
  !define Shortcut "CloudWork"
  !define Label "CloudWork Client"
!endif
Name "${Label} ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${App}"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
!define MUI_ICON "CloudWork.ico"
!define MUI_UNICON "CloudWork.ico"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${App}.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
AllowSkipFiles off
Var RestartTray
Var ExtractLock
!define Entry "Software\Microsoft\Windows\CurrentVersion\Uninstall\${App}"
Var Previous
!define RunKey "Software\Microsoft\Windows\CurrentVersion\Run"

; GuardUpdate owns Guard across directory moves. Its child setup still takes
; Extract, which also keeps the tray out until all files are closed.
!macro LockProgram operation
  SetShellVarContext current
  ; Local mutexes cannot serialize a service-session install with the user's tray.
  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  System::Call 'kernel32::ProcessIdToSessionId(i r0, *i .r1) i .r2'
  StrCmp $2 0 noninteractive
  StrCmp $1 0 noninteractive session_ok
  noninteractive:
    SetErrorLevel 3
    DetailPrint "请从登录用户的交互桌面运行安装或卸载程序，不能在会话 0 中执行。"
    Abort
  session_ok:
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\${App}" 0 foreign
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${App}.Extract") p .r0 ?e'
  Pop $1
  StrCpy $ExtractLock $0
  StrCmp $0 0 busy
  StrCmp $1 183 busy
  !if "${operation}" == "install"
    ReadEnvStr $0 CW_GUARDED_SETUP
    StrCmp $0 1 locked
  !endif
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\${App}.Guard") p .r0 ?e'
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

!macro CheckExisting
  ReadRegStr $0 HKCU "${Entry}" "UninstallString"
  StrCmp $0 '"$INSTDIR\Uninstall.exe"' 0 foreign
  IfFileExists "$INSTDIR\Uninstall.exe" 0 foreign
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i .r0'
  IntOp $0 $0 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  StrCmp $0 0 0 foreign
!macroend

!macro PrepareExisting operation
  ; Use our own preflight, never use the previous installation for preflight.
  File /oname=PrepareUpgrade.exe "${STAGE}/${App}.exe"
  DetailPrint "正在退出旧版 CloudWork 并等待文件释放…"
  ClearErrors
  ExecWait '"$PLUGINSDIR\PrepareUpgrade.exe" --prepare-upgrade' $RestartTray
  IfErrors busy
  StrCmp $RestartTray 0 prepared
  StrCmp $RestartTray 10 prepared
  StrCmp $RestartTray 11 prepared
  !if "${operation}" == "install"
    ; The old tray acknowledged exit but a runtime file stayed locked. Never
    ; move either tree. Uninstall does not opt into relaunching the application.
    StrCmp $RestartTray 20 stopped_busy
    StrCmp $RestartTray 21 stopped_busy busy
    stopped_busy:
      IntOp $RestartTray $RestartTray - 10
      Goto resume_old
  !else
  Goto busy
  !endif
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
  !insertmacro CheckExisting
  ; Keep unknown legacy files intact. Never prune manual backups as verified updates.
  ClearErrors
  IfFileExists "$PLUGINSDIR\payload\development-public.pem" cert_done
  IfFileExists "$INSTDIR\development-public.pem" 0 cert_done
  System::Call 'kernel32::CopyFileW(w "$INSTDIR\development-public.pem", w "$PLUGINSDIR\payload\development-public.pem", i 1) i .r0'
  StrCmp $0 0 incomplete
  cert_done:
  CreateDirectory "$LOCALAPPDATA\${App}\backups"
  GetTempFileName $0 "$LOCALAPPDATA\${App}\backups"
  IfErrors incomplete
  StrCpy $Previous "$0.previous"
  Delete "$0"
  IfErrors incomplete
  !insertmacro PrepareExisting install
  ClearErrors
  Rename "$INSTDIR" "$Previous"
  IfErrors resume_old
  DetailPrint "旧版已备份至 $Previous"
  publish:
  ClearErrors
  Rename "$PLUGINSDIR\payload" "$INSTDIR"
  IfErrors 0 register
  StrCmp $Previous "" incomplete
  ClearErrors
  Rename "$Previous" "$INSTDIR"
  IfErrors incomplete resume_old
  register:
  ClearErrors
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\${Shortcut}.lnk" "$INSTDIR\${App}.exe" "" "$INSTDIR\${App}.exe" 0
  WriteRegStr HKCU "${Entry}" "DisplayName" "${Label}"
  WriteRegStr HKCU "${Entry}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${Entry}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${Entry}" "DisplayIcon" "$INSTDIR\${App}.exe"
  IfErrors incomplete
  ; Refresh only these shell items when an upgrade replaces a previously iconless executable.
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "$INSTDIR\${App}.exe", p 0)'
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "$SMPROGRAMS\${Shortcut}.lnk", p 0)'
  Goto done
  resume_old:
    ; Only after a failed move or a successful rollback, never a foreign directory.
    StrCmp $RestartTray 10 verify_old
    StrCmp $RestartTray 11 verify_old incomplete
    verify_old:
    !insertmacro CheckExisting
    ClearErrors
    ExecWait '"$PLUGINSDIR\PrepareUpgrade.exe" --verify-previous $RestartTray' $0
    IfErrors incomplete
    StrCmp $0 0 0 incomplete
    System::Call 'kernel32::CloseHandle(p $ExtractLock)'
    StrCmp $RestartTray 11 0 +3
      Exec '"$INSTDIR\${App}.exe" --connect-cua'
      Goto incomplete
    StrCmp $RestartTray 10 0 incomplete
      Exec '"$INSTDIR\${App}.exe" --tray'
  incomplete:
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "安装未完成。请检查磁盘空间、临时目录所在卷及文件占用。如旧版已移出，备份位置：$Previous" /SD IDOK
    Abort
  done:
  System::Call 'kernel32::CloseHandle(p $ExtractLock)'
  SetErrorLevel 0
  StrCmp $RestartTray 11 0 +3
    Exec '"$INSTDIR\${App}.exe" --connect-cua'
    Goto restored
  StrCmp $RestartTray 10 0 restored
    IfSilent 0 +3
      Exec '"$INSTDIR\${App}.exe" --tray'
      Goto restored
    Exec '"$INSTDIR\${App}.exe"'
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
  !insertmacro CheckExisting
  !insertmacro PrepareExisting uninstall
  Push "$INSTDIR"
  Call un.CheckTree
  ; Generated only from this payload. Non-empty directories are retained.
  ClearErrors
  !include "${CLEANUP}"
  IfFileExists "$INSTDIR\${App}.exe" busy
  IfFileExists "$INSTDIR\node.exe" busy
  ReadRegStr $0 HKCU "${RunKey}" "${App}"
  StrCmp $0 '"$INSTDIR\${App}.exe" --connect-cua' 0 +2
    DeleteRegValue HKCU "${RunKey}" "${App}"
  Delete "$SMPROGRAMS\${Shortcut}.lnk"
  DeleteRegKey HKCU "${Entry}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  System::Call 'kernel32::CloseHandle(p $ExtractLock)'
  SetErrorLevel 0
SectionEnd
