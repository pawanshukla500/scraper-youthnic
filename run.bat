@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Flipkart ^& Multi-Marketplace Scraper — Localhost Launcher
cd /d "%~dp0"

REM ============================================================
REM   Color and Header
REM ============================================================
cls
echo.
echo  ======================================================================
echo     FLIPKART ^& MULTI-MARKETPLACE SCRAPER SUITE — LOCALHOST LAUNCHER
echo  ======================================================================
echo.

REM ============================================================
REM   1. Detect Node.js Runtime
REM ============================================================
set "NODE_CMD="

REM Check system PATH first
where node >nul 2>&1
if not errorlevel 1 (
    set "NODE_CMD=node"
    goto :NODE_CHECK_DONE
)

REM Check bundled portable Node.js runtimes
if exist "Flipkart-Scraper-Worker-Tool\engine\runtime\node.exe" (
    set "NODE_CMD=%~dp0Flipkart-Scraper-Worker-Tool\engine\runtime\node.exe"
    goto :NODE_CHECK_DONE
)

if exist "portable-kit\runtime\node.exe" (
    set "NODE_CMD=%~dp0portable-kit\runtime\node.exe"
    goto :NODE_CHECK_DONE
)

:NODE_NOT_FOUND
echo  [ERROR] Node.js was not found on your system or in bundled runtimes.
echo.
echo  Please install Node.js v20 or newer from:
echo    https://nodejs.org/
echo.
echo  Or build the bundled portable worker by running:
echo    powershell -ExecutionPolicy Bypass -File build-desktop-worker.ps1
echo.
pause
exit /b 1

:NODE_CHECK_DONE

REM ============================================================
REM   2. Check Configuration File (.env)
REM ============================================================
if not exist ".env" (
    if exist ".env.example" (
        echo  [*] No .env found. Creating .env from .env.example...
        copy /Y ".env.example" ".env" >nul
        echo  [+] Created default .env file.
    ) else (
        echo  [WARNING] No .env found. The application will use default settings.
    )
)

REM Extract PORT and ADMIN_EMAIL from .env (default to 8080 if unset)
set "APP_PORT=8080"
set "ADMIN_EMAIL=returnorders@vbexports.co.in"
if exist ".env" (
    for /f "tokens=1,2 delims==" %%A in ('type .env 2^>nul ^| findstr /i "^PORT="') do (
        set "APP_PORT=%%B"
    )
    for /f "tokens=1,2 delims==" %%A in ('type .env 2^>nul ^| findstr /i "^ADMIN_EMAIL="') do (
        set "ADMIN_EMAIL=%%B"
    )
)
REM Trim spaces
set "APP_PORT=%APP_PORT: =%"
if "%APP_PORT%"=="" set "APP_PORT=8080"
set "ADMIN_EMAIL=%ADMIN_EMAIL: =%"
set "WORKER_PORT=48291"

REM ============================================================
REM   3. Parse CLI Argument (if provided)
REM ============================================================
set "PARAM=%~1"
if /i "%PARAM%"=="all"    goto :DO_START_ALL
if /i "%PARAM%"=="start"  goto :DO_START_ALL
if /i "%PARAM%"=="web"    goto :DO_START_WEB
if /i "%PARAM%"=="worker" goto :DO_START_WORKER
if /i "%PARAM%"=="test"   goto :DO_RUN_TESTS
if /i "%PARAM%"=="stop"   goto :DO_STOP_ALL
if /i "%PARAM%"=="open"   goto :DO_OPEN_BROWSER

REM ============================================================
REM   4. Interactive Menu (If run with no arguments)
REM ============================================================
echo  Detected Configuration:
echo    - Node Runtime : %NODE_CMD%
echo    - Web App Port : %APP_PORT% (http://localhost:%APP_PORT%)
echo    - Worker Port  : %WORKER_PORT% (http://127.0.0.1:%WORKER_PORT%)
echo    - Admin User   : %ADMIN_EMAIL%
echo.
echo  Choose an action:
echo.
echo    [1] Start Full Suite (Web Dashboard + Desktop Scraper Worker)  [RECOMMENDED]
echo    [2] Start Web Dashboard Only        (http://localhost:%APP_PORT%)
echo    [3] Start Desktop Scraper Worker Only (http://127.0.0.1:%WORKER_PORT%)
echo    [4] Open Web Dashboard in Default Browser
echo    [5] Run Verification and Security Tests
echo    [6] Stop All Local Scraper Processes
echo    [0] Exit
echo.
set /p "CHOICE=Enter choice [1-6, 0] (Default = 1): "
if defined CHOICE set "CHOICE=%CHOICE: =%"

if "%CHOICE%"=="" goto :DO_START_ALL
if "%CHOICE%"=="1" goto :DO_START_ALL
if "%CHOICE%"=="2" goto :DO_START_WEB
if "%CHOICE%"=="3" goto :DO_START_WORKER
if "%CHOICE%"=="4" goto :DO_OPEN_BROWSER
if "%CHOICE%"=="5" goto :DO_RUN_TESTS
if "%CHOICE%"=="6" goto :DO_STOP_ALL
if "%CHOICE%"=="0" exit /b 0

echo  Invalid choice. Launching recommended full suite...
goto :DO_START_ALL


REM ============================================================
REM   ACTION: START BOTH WEB DASHBOARD & DESKTOP WORKER
REM ============================================================
:DO_START_ALL
echo.
echo  ======================================================================
echo    Starting Full Suite: Web Dashboard + Desktop Scraper Worker...
echo  ======================================================================
echo.

REM Pre-flight: Cleanly release ports if already occupied to prevent EADDRINUSE
powershell -NoProfile -Command ^
  "Get-NetTCPConnection -LocalPort %APP_PORT%, %WORKER_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

REM Optional firewall allow for LAN sharing
netsh advfirewall firewall show rule name="Flipkart Scraper Web %APP_PORT%" >nul 2>&1
if errorlevel 1 (
    netsh advfirewall firewall add rule name="Flipkart Scraper Web %APP_PORT%" dir=in action=allow protocol=TCP localport=%APP_PORT% >nul 2>&1
)

REM 1. Start Web Dashboard
echo  [1/2] Launching Web Dashboard on port %APP_PORT%...
start "Flipkart Scraper Web Dashboard - Port %APP_PORT%" cmd /k ""%NODE_CMD%" src\index.js"

REM 2. Start Desktop Scraper Worker
echo  [2/2] Launching Desktop Scraper Worker on port %WORKER_PORT%...
start "Flipkart Desktop Scraper Worker - Port %WORKER_PORT%" cmd /k ""%NODE_CMD%" desktop-worker\src\server.js"

echo  Waiting for Web Dashboard to initialize (http://localhost:%APP_PORT%)...
powershell -NoProfile -Command ^
  "for ($i=0; $i -lt 15; $i++) { " ^
  "  try { $r = Invoke-RestMethod -Uri 'http://localhost:%APP_PORT%/healthz' -TimeoutSec 1 -ErrorAction Stop; if ($r.ok) { exit 0 } } catch {} " ^
  "  Start-Sleep -Seconds 1 " ^
  "}"

REM Open browser
start http://localhost:%APP_PORT%/

:LIVE_DASHBOARD
echo.
echo  ======================================================================
echo    SERVICES ARE RUNNING!
echo  ======================================================================
echo.
echo    * Web Dashboard : http://localhost:%APP_PORT%
echo    * Desktop Worker: http://127.0.0.1:%WORKER_PORT%
echo    * Admin Account : %ADMIN_EMAIL%
echo.
echo    * Share with team on the same Wi-Fi / LAN:
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4 Address"') do (
    for /f "tokens=* delims= " %%b in ("%%a") do echo        http://%%b:%APP_PORT%
)
echo.
echo  ----------------------------------------------------------------------
echo  Live Controls:
echo    [O] Re-open Web Dashboard in browser
echo    [W] Open Desktop Worker GUI in browser
echo    [T] Run Verification Tests
echo    [S] Stop all services and exit
echo    [Q] Quit this launcher (keep background services running)
echo  ----------------------------------------------------------------------

set "CMD_ACT="
set /p "CMD_ACT=Select action [O, W, T, S, Q]: "
if defined CMD_ACT set "CMD_ACT=%CMD_ACT: =%"

if /i "%CMD_ACT%"=="O" (
    start http://localhost:%APP_PORT%/
    goto :LIVE_DASHBOARD
)
if /i "%CMD_ACT%"=="W" (
    start http://127.0.0.1:%WORKER_PORT%/
    goto :LIVE_DASHBOARD
)
if /i "%CMD_ACT%"=="T" (
    call :DO_RUN_TESTS
    goto :LIVE_DASHBOARD
)
if /i "%CMD_ACT%"=="S" (
    goto :DO_STOP_ALL
)
if /i "%CMD_ACT%"=="Q" (
    echo Launcher closed. Services remain running in their respective windows.
    exit /b 0
)

goto :LIVE_DASHBOARD


REM ============================================================
REM   ACTION: START WEB DASHBOARD ONLY
REM ============================================================
:DO_START_WEB
echo.
echo  Starting Web Dashboard on http://localhost:%APP_PORT%...
powershell -NoProfile -Command ^
  "Get-NetTCPConnection -LocalPort %APP_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

start "Flipkart Scraper Web Dashboard - Port %APP_PORT%" cmd /k ""%NODE_CMD%" src\index.js"
echo  Waiting for Web Dashboard to initialize (http://localhost:%APP_PORT%)...
powershell -NoProfile -Command ^
  "for ($i=0; $i -lt 15; $i++) { " ^
  "  try { $r = Invoke-RestMethod -Uri 'http://localhost:%APP_PORT%/healthz' -TimeoutSec 1 -ErrorAction Stop; if ($r.ok) { exit 0 } } catch {} " ^
  "  Start-Sleep -Seconds 1 " ^
  "}"
start http://localhost:%APP_PORT%/
echo  Web Dashboard started in new window and opened in browser.
exit /b 0


REM ============================================================
REM   ACTION: START DESKTOP WORKER ONLY
REM ============================================================
:DO_START_WORKER
echo.
echo  Starting Desktop Scraper Worker on http://127.0.0.1:%WORKER_PORT%...
powershell -NoProfile -Command ^
  "Get-NetTCPConnection -LocalPort %WORKER_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

start "Flipkart Desktop Scraper Worker - Port %WORKER_PORT%" cmd /k ""%NODE_CMD%" desktop-worker\src\server.js"
ping 127.0.0.1 -n 3 >nul
start http://127.0.0.1:%WORKER_PORT%/
echo  Desktop Worker started in new window and opened in browser.
exit /b 0


REM ============================================================
REM   ACTION: OPEN BROWSER
REM ============================================================
:DO_OPEN_BROWSER
echo  Opening http://localhost:%APP_PORT% in browser...
start http://localhost:%APP_PORT%/
exit /b 0


REM ============================================================
REM   ACTION: RUN TESTS
REM ============================================================
:DO_RUN_TESTS
echo.
echo  ======================================================================
echo    Running Automated Verification and Security Tests
echo  ======================================================================
echo.
"%NODE_CMD%" scripts\test-pipeline-integration.js
echo.
"%NODE_CMD%" scripts\test-all-security-fixes.js
echo.
pause
exit /b 0


REM ============================================================
REM   ACTION: STOP ALL PROCESSES
REM ============================================================
:DO_STOP_ALL
echo.
echo  Stopping any active scraper Node.js processes on ports %APP_PORT% and %WORKER_PORT%...
powershell -NoProfile -Command ^
  "Get-NetTCPConnection -LocalPort %APP_PORT%, %WORKER_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }; Write-Host '  [+] Ports %APP_PORT% and %WORKER_PORT% stopped.'"
echo  Done.
ping 127.0.0.1 -n 3 >nul
exit /b 0
