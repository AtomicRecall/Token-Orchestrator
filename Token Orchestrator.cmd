@echo off
rem Double-click to start Token Orchestrator in its own window.
rem Falls back to the console + your browser when the desktop window is not installed (run install.ps1).
set "EXE=%~dp0desktop\node_modules\electron\dist\electron.exe"
if exist "%EXE%" (
  start "" "%EXE%" "%~dp0desktop"
) else (
  powershell -NoProfile -File "%~dp0start.ps1" %*
)
