@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo.
echo  Flipkart Offer Scraper — Portable
echo  =================================
echo.

if not exist "runtime\node.exe" (
  echo ERROR: Bundled Node.js missing. Run build-portable.ps1 on the build PC first.
  pause
  exit /b 1
)

if not exist "app\.env" (
  echo First run: creating app\.env from template...
  copy /Y "app\.env.example" "app\.env" >nul
  echo.
  echo  Edit app\.env now:
  echo    - DATABASE_URL  ^(LAN Postgres^)
  echo    - FLIPKART_EMAIL / FLIPKART_PASSWORD
  echo.
  notepad "app\.env"
  echo.
  echo After saving .env, press any key to continue...
  pause >nul
)

REM Prefer system Google Chrome (no giant Chromium in the package)
set "PUPPETEER_SKIP_DOWNLOAD=true"
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  set "PUPPETEER_EXECUTABLE_PATH=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
) else if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" (
  set "PUPPETEER_EXECUTABLE_PATH=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
)

REM Firewall allow once
netsh advfirewall firewall show rule name="Flipkart Offer Scraper 8080" >nul 2>&1
if errorlevel 1 (
  netsh advfirewall firewall add rule name="Flipkart Offer Scraper 8080" dir=in action=allow protocol=TCP localport=8080 >nul 2>&1
)

echo  Running migrations...
"runtime\node.exe" "app\scripts\run-migration.js"
if errorlevel 1 (
  echo Migration failed — check DATABASE_URL in app\.env
  pause
  exit /b 1
)

echo.
echo  Starting app...
start "Flipkart Offer Scraper" /D "%~dp0app" cmd /c ""%~dp0runtime\node.exe" src\index.js"

timeout /t 2 /nobreak >nul
echo.
echo  Open on THIS PC:   http://localhost:8080
echo  Team on same LAN:
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4 Address"') do (
  for /f "tokens=* delims= " %%b in ("%%a") do echo                     http://%%b:8080
)
echo.
echo  Keep this window open. Close the "Flipkart Offer Scraper" window to stop.
echo.
pause
