@echo off
rem Builds dist\HDZeroBridge.exe - a standalone bridge + web page (no Python required).
rem Run once on Windows:  bridge\build_exe.bat
setlocal
cd /d "%~dp0"

set "PYCMD=python"
where py >nul 2>nul && set "PYCMD=py -3"
%PYCMD% -m pip install --quiet --upgrade pyinstaller || (
  echo Failed to install PyInstaller.
  pause
  exit /b 1
)

%PYCMD% -m PyInstaller --noconfirm --clean --onefile --name HDZeroBridge ^
  --add-data "..\HDZeroProgrammer.html;." ^
  hdzero_bridge.py || (
  echo Build failed.
  pause
  exit /b 1
)

echo.
echo Built: %~dp0dist\HDZeroBridge.exe
echo Copy that exe anywhere (e.g. the desktop) - double click it and the page opens.
pause
