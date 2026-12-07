@echo off
start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --user-data-dir="%~dp0edge-profile" --no-first-run edge://extensions
