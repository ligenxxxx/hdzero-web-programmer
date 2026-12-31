@echo off
rem Starts a tiny local web server for the modular app (enables WebUSB) and opens Chrome.
rem The single file build (HDZeroProgrammer.html) does not need this.
setlocal
cd /d "%~dp0"

set "PORT=8080"
set "PYCMD=python"
where py >nul 2>nul && set "PYCMD=py -3"
%PYCMD% --version >nul 2>nul || (
  echo Python 3 is required. Install it from https://www.python.org/downloads/
  pause
  exit /b 1
)

echo Starting the HDZero programmer page on http://127.0.0.1:%PORT%/
start "HDZero programmer server" /min cmd /c "%PYCMD% -m http.server %PORT% --bind 127.0.0.1 --directory web"
timeout /t 2 >nul
start "" "http://127.0.0.1:%PORT%/"
echo.
echo Use Chrome or Edge for the page (WebUSB is required for a direct connection).
echo Close the minimized "HDZero programmer server" window when you are done.
timeout /t 3 >nul
