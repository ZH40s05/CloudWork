Unicode true
RequestExecutionLevel user
ManifestDPIAware true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
Name "CloudWork 服务端 ${VERSION}"
OutFile "${OUTPUT}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "CloudWork 服务端"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "FileDescription" "CloudWork 服务端安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "CloudWork contributors"
!define MUI_ICON "${APPICON}"
!define MUI_UNICON "${APPICON}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 CloudWork 服务端"
!define MUI_WELCOMEPAGE_TEXT "此向导将为当前 Windows 用户安装 CloudWork 服务端 ${VERSION}，并创建桌面和开始菜单快捷方式。$\r$\n$\r$\n首次安装不会启动监听，也不会修改防火墙。请在应用中选择可信网络，再启动服务。$\r$\n$\r$\n升级会自动退出旧版并短暂断开连接，保留配置和配对。若旧版以管理员权限运行，Windows 将请求授权以退出旧窗口。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "CloudWork 服务端已安装"
!define MUI_FINISHPAGE_TEXT "首次使用请打开「本机服务」，选择可信 IPv4 地址，保存后点击「启动服务」。如需登录自启，请在应用内开启。$\r$\n$\r$\n点击右上角问号可查看配对引导。关闭窗口后，应用会保留在托盘。"
!ifndef TEST_BUILD
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "打开 CloudWork 服务端"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenHub
!endif
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "即将停止 CloudWork 服务端，移除程序、快捷方式和登录启动项。已连接的设备将断开。$\r$\n$\r$\n配对、配置、证书和备份将保留，重新安装时可继续使用。安装程序将自动退出本机管理应用。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
AllowSkipFiles off
!macro Init
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "需要 Windows x64。" /SD IDOK
    SetErrorLevel 10
    Abort
  ${EndIf}
  SetRegView 64
  StrCpy $INSTDIR "$LOCALAPPDATA\CloudWorkHub"
!macroend
Function .onInit
  !insertmacro Init
FunctionEnd
Function un.onInit
  !insertmacro Init
FunctionEnd
!ifndef TEST_BUILD
Function OpenHub
  ExecShell "open" "$SMPROGRAMS\CloudWork Server.lnk"
FunctionEnd
!endif

!macro Setup action
  SetOutPath "$PLUGINSDIR"
  File /oname=setup.ps1 "${HELPER}"
  File /oname=library.ps1 "${MANAGER}"
  SetOutPath "$PLUGINSDIR\handoff"
  File /oname=PrepareUpgrade.exe "${HANDOFF}"
  SetOutPath "$PLUGINSDIR"
  DetailPrint "正在核验安装文件和当前用户权限…"
  ; This installer is a 32-bit process. STARTUPINFO and PROCESS_INFORMATION
  ; have the caller’s layout (68/16 bytes), even with a 64-bit target.
  ; Never create a console, inherit its handles or wait for Node/WebView pipes.
  StrCpy $0 1
  StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  StrCpy $9 ""
  IfSilent 0 +2
    StrCpy $9 "-SilentSetup"
  StrCpy $2 '"$1" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\setup.ps1" -Mode ${action} -PackageVersion ${VERSION} -ArchiveHash ${SHA256} -HandoffHash ${HANDOFF_SHA256} $9'
  System::Alloc 68
  Pop $3
  System::Alloc 16
  Pop $4
  System::Call '*$3(i 68)'
  ${DisableX64FSRedirection}
  ; PowerShell must not resolve .NET references against the NSIS plug-in System.dll.
  System::Call 'kernel32::CreateProcessW(w r1, w r2, p 0, p 0, i 0, i 0x08000000, p 0, w "$SYSDIR", p r3, p r4) i.r5'
  ${EnableX64FSRedirection}
  ${If} $5 != 0
    System::Call '*$4(p .r6, p .r7)'
    System::Call 'kernel32::CloseHandle(p r7)'
    StrCpy $8 ""
    ${Do}
      System::Call 'kernel32::WaitForSingleObject(p r6, i 200) i.r7'
      ${If} $7 != 258
        ${ExitDo}
      ${EndIf}
      ; This runs on the NSIS worker, not on the wizard’s window thread.
      ClearErrors
      FileOpen $9 "$PLUGINSDIR\phase" r
      ${IfNot} ${Errors}
        FileRead $9 $5
        FileClose $9
        ${If} $5 != $8
          StrCpy $8 $5
          ${If} $5 == "extract"
            DetailPrint "正在解压服务端组件…"
          ${ElseIf} $5 == "identify"
            DetailPrint "正在核对现有服务端进程…"
          ${ElseIf} $5 == "authorize"
            DetailPrint "旧版以管理员权限运行。请在 Windows 提示中允许升级助手退出旧版…"
          ${ElseIf} $5 == "close"
            DetailPrint "正在退出旧版管理窗口和托盘…"
          ${ElseIf} $5 == "install"
            DetailPrint "正在安装运行库和应用…"
          ${ElseIf} $5 == "switch"
            DetailPrint "正在备份配置并切换版本，稍后将恢复原服务状态…"
          ${ElseIf} $5 == "register"
            DetailPrint "正在更新快捷方式和卸载信息…"
          ${ElseIf} $5 == "remove"
            DetailPrint "正在停止服务并移除程序，保留用户数据…"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${Loop}
    ${If} $7 == 0
      System::Call 'kernel32::GetExitCodeProcess(p r6, *i .r0) i.r5'
      ${If} $5 == 0
        StrCpy $0 1
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r6)'
  ${EndIf}
  System::Free $4
  System::Free $3
  ClearErrors
  ${If} $0 != 0
    StrCpy $1 "安装助手未正常完成。请确认 Windows PowerShell 5.1 可以运行，展开详情查看当前步骤。"
    ${If} $0 == 13
      StrCpy $1 "管理应用正忙或无法确认已退出。请先保存设置、关闭弹窗或完成当前操作，再重试。"
    ${ElseIf} $0 == 14
      StrCpy $1 "检测到未知目录、快捷方式或安装记录。为保护现有数据，操作已取消。"
    ${ElseIf} $0 == 15
      StrCpy $1 "已存在更高版本。请使用对应版本的安装程序。"
    ${ElseIf} $0 == 16
      StrCpy $1 "服务管理器忙，请稍后重试。"
    ${ElseIf} $0 == 11
      StrCpy $1 "安装文件校验失败，请重新下载。"
    ${ElseIf} $0 == 10
      StrCpy $1 "请在 Windows x64 交互桌面中运行安装程序。"
    ${ElseIf} $0 == 12
      StrCpy $1 "当前用户目录与 Windows 的本地应用数据目录不一致，未改动安装。"
    ${ElseIf} $0 == 17
      StrCpy $1 "旧版管理程序以管理员权限运行。请双击安装程序并允许 Windows 授权，或从托盘退出旧版后重试。不要使用其他账户授权。"
    ${ElseIf} $0 == 18
      StrCpy $1 "无法核对正在运行的服务端进程。请确认使用原安装账户，并从旧版「本机服务」停止服务后重试。"
    ${ElseIf} $0 == 20
      StrCpy $1 "无法验证现有安装记录或目录权限。请使用原安装账户重试，不要删除数据目录。"
    ${ElseIf} $0 == 21
      StrCpy $1 "安装包解压失败。请检查临时目录和可用空间，或重新下载安装包。"
    ${ElseIf} $0 == 22
      StrCpy $1 "无法写入本账户的服务端文件，请检查可用空间和目录权限。"
    ${ElseIf} $0 == 23
      StrCpy $1 "切换版本或恢复服务时失败。请打开「本机服务」检查当前状态，保留数据目录及备份。"
    ${ElseIf} $0 == 24
      StrCpy $1 "注册快捷方式或卸载信息失败，请重试安装以修复注册信息。"
    ${ElseIf} $0 == 25
      StrCpy $1 "卸载未完成。请检查服务状态和文件占用，再重试。"
    ${EndIf}
    StrCpy $2 ""
    ClearErrors
    FileOpen $9 "$PLUGINSDIR\report" r
    ${IfNot} ${Errors}
      FileRead $9 $5
      FileClose $9
      StrCpy $2 "$\r$\n$\r$\n诊断日志：$TEMP\$5"
    ${EndIf}
    DetailPrint "$1 ($0)$2"
    MessageBox MB_ICONSTOP|MB_OK "$1 ($0)$2" /SD IDOK
    SetErrorLevel $0
    Abort
  ${EndIf}
  SetErrorLevel 0
!macroend

Section "CloudWork Server"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  SetCompress off
  File /oname=payload.zip "${ARCHIVE}"
  SetCompress auto
  WriteUninstaller "$PLUGINSDIR\remove.exe"
  !insertmacro Setup Install
SectionEnd
Section "Uninstall"
  InitPluginsDir
  !insertmacro Setup Remove
SectionEnd
