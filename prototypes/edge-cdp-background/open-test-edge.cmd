@echo off
setlocal
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" (
  echo Microsoft Edge was not found.
  pause
  exit /b 1
)
"%SystemRoot%\System32\curl.exe" --noproxy "*" --fail --silent --max-time 3 --output NUL http://127.0.0.1:49376/foreground.html
if errorlevel 1 (
  echo The local fixture server at 127.0.0.1:49376 is not responding.
  pause
  exit /b 1
)
start "" "%EDGE%" --user-data-dir="%~dp0edge-test-data" --no-first-run --no-default-browser-check http://127.0.0.1:49376/foreground.html edge://extensions/
