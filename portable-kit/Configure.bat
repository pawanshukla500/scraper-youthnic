@echo off
cd /d "%~dp0"
if not exist "app\.env" copy /Y "app\.env.example" "app\.env" >nul
notepad "app\.env"
echo Saved. You can run Start.bat now.
pause
