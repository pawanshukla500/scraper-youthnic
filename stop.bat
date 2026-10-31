@echo off
setlocal EnableExtensions
title Flipkart ^& Multi-Marketplace Scraper — Stop Local Services
cd /d "%~dp0"

echo.
echo  ======================================================================
echo     STOPPING FLIPKART ^& MULTI-MARKETPLACE SCRAPER LOCAL SERVICES
echo  ======================================================================
echo.

set "APP_PORT=8080"
if exist ".env" (
    for /f "tokens=1,2 delims==" %%A in ('type .env 2^>nul ^| findstr /i "^PORT="') do (
        set "APP_PORT=%%B"
    )
)
set "APP_PORT=%APP_PORT: =%"
if "%APP_PORT%"=="" set "APP_PORT=8080"
set "WORKER_PORT=48291"

echo  Checking for active processes on ports %APP_PORT% and %WORKER_PORT%...
powershell -NoProfile -Command ^
  "$ports = @(%APP_PORT%, %WORKER_PORT%); " ^
  "$killed = 0; " ^
  "foreach ($p in $ports) { " ^
  "  $conns = Get-NetTCPConnection -LocalPort $p -ErrorAction SilentlyContinue; " ^
  "  foreach ($c in $conns) { " ^
  "    try { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; $killed++ } catch {} " ^
  "  } " ^
  "} " ^
  "if ($killed -gt 0) { Write-Host \"  [+] Successfully stopped $killed process(es).\" -ForegroundColor Green } else { Write-Host '  [*] No active scraper services were running.' -ForegroundColor Yellow }"

echo.
echo  All local scraper services stopped cleanly.
ping 127.0.0.1 -n 3 >nul
exit /b 0
