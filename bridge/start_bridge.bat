@echo off
rem Starts the CH341 bridge and opens the programmer page in the default browser.
rem Good for Windows machines with the WCH driver installed. Needs Python 3.
setlocal
cd /d "%~dp0"

set "PYCMD=python"
where py >nul 2>nul && set "PYCMD=py -3"
%PYCMD% --version >nul 2>nul || (
  echo Python 3 is required: https://www.python.org/downloads/
  echo Alternatively use HDZeroBridge.exe from the releases page.
  pause
  exit /b 1
)

%PYCMD% hdzero_bridge.py --open
pause
