@echo off
start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --user-data-dir="%~dp0edge-profile" --no-first-run --disable-sync --no-default-browser-check edge://extensions
