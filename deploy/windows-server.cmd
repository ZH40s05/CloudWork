@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" if exist "%~dp0CloudWorkServer.exe" (
  start "" "%~dp0CloudWorkServer.exe"
  exit /b 0
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows-server.ps1" %*
if errorlevel 1 if "%~1"=="" pause
exit /b %errorlevel%
