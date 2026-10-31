@echo off
setlocal
cd /d "%~dp0.."

echo.
echo  Flipkart Offer Scraper — Same LAN only (not public)
echo  ==================================================
echo.

netsh advfirewall firewall show rule name="Flipkart Offer Scraper 8080" >nul 2>&1
if errorlevel 1 (
  echo  Adding Windows Firewall allow rule for port 8080 (one-time^)...
  netsh advfirewall firewall add rule name="Flipkart Offer Scraper 8080" dir=in action=allow protocol=TCP localport=8080 >nul 2>&1
)

start "flipkart-scraper" cmd /c "node src\index.js"
timeout /t 2 /nobreak >nul

echo.
echo  Team mates on the SAME Wi-Fi / office LAN open:
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4 Address"') do (
  for /f "tokens=* delims= " %%b in ("%%a") do echo    http://%%b:8080
)
echo.
echo  They register/login on that URL. Keep this PC on.
echo  Press any key to stop noting — app keeps running in its window.
pause >nul
