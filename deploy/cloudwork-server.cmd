@echo off
setlocal DisableDelayedExpansion
if not defined CW_HOME set "CW_HOME=%LOCALAPPDATA%\CloudWorkServer"
"%~dp0node.exe" "%~dp0server\hub.mjs"
exit /b %errorlevel%
