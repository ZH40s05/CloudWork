@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0..\.."
set "CW_DRIVER=%CD%\driver\cua-driver.exe"
"%CD%\node.exe" "%~dp0desktop-check.mjs"
pause
