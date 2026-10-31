# Build script to generate the self-contained Flipkart-Offer-Scraper-Tool package and ZIP

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$TargetDir = Join-Path $ScriptDir "Flipkart-Offer-Scraper-Tool"
$ZipFile = Join-Path $ScriptDir "Flipkart-Offer-Scraper-Windows.zip"

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   BUILDING FLIPKART OFFER SCRAPER PORTABLE PACKAGE         " -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

# 1. Prepare Target Directory Structure
if (Test-Path $TargetDir) {
    Write-Host "[*] Cleaning old package directory..." -ForegroundColor Yellow
    Remove-Item $TargetDir -Recurse -Force
}

$RuntimeDir = Join-Path $TargetDir "engine\runtime"
$SrcDir = Join-Path $TargetDir "engine\src"
$DataDir = Join-Path $TargetDir "engine\data\chrome-seller-profile"

New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
New-Item -ItemType Directory -Path $SrcDir -Force | Out-Null
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# 2. Compile Native Windows Launcher Executable (.exe)
Write-Host "[*] Compiling Flipkart-Offer-Scraper.exe..." -ForegroundColor Cyan
$CscPath = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$SourceCs = Join-Path $ScriptDir "scripts\FlipkartOfferScraper.cs"
$TargetExe = Join-Path $TargetDir "Flipkart-Offer-Scraper.exe"

& $CscPath /target:exe /optimize+ /platform:anycpu /out:$TargetExe $SourceCs
if ($LASTEXITCODE -ne 0) {
    throw "CSC compilation failed with code $LASTEXITCODE"
}
Write-Host "    [+] Compiled Flipkart-Offer-Scraper.exe successfully!" -ForegroundColor Green

# 3. Copy Portable Node.js Runtime (so employee PC needs zero node/python install)
Write-Host "[*] Bundling portable Node.js runtime into engine\runtime\node.exe..." -ForegroundColor Cyan
$SystemNode = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $SystemNode)) {
    $SystemNode = (Get-Command node).Source
}
Copy-Item $SystemNode (Join-Path $RuntimeDir "node.exe") -Force
Write-Host "    [+] Copied node.exe ($([math]::Round((Get-Item (Join-Path $RuntimeDir 'node.exe')).Length / 1MB, 1)) MB)" -ForegroundColor Green

# 4. Copy Source Files to engine\src
Write-Host "[*] Copying scraper source code to engine\src..." -ForegroundColor Cyan
Copy-Item (Join-Path $ScriptDir "src") (Join-Path $TargetDir "engine") -Recurse -Force

# 5. Copy node_modules to engine\node_modules
Write-Host "[*] Copying node_modules to engine\node_modules..." -ForegroundColor Cyan
$SourceModules = Join-Path $ScriptDir "node_modules"
$TargetModules = Join-Path $TargetDir "engine\node_modules"
Copy-Item $SourceModules $TargetModules -Recurse -Force
Write-Host "    [+] node_modules copied cleanly." -ForegroundColor Green

# 6. Create Run-Scraper.bat as alternate launcher
$BatContent = @"
@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Flipkart Offer Scraper - Desktop Manual Sync

if not exist "engine\runtime\node.exe" (
    echo [ERROR] Bundled engine missing! Please unzip the full folder.
    pause
    exit /b 1
)

echo.
echo ============================================================
echo   Starting Flipkart Offer Scraper...
echo ============================================================
echo.

"engine\runtime\node.exe" "engine\src\scraper\local-offer-scraper.js"

echo.
pause
"@

Set-Content (Join-Path $TargetDir "Run-Scraper.bat") -Value $BatContent -Encoding ASCII

# 7. Create README.txt for employees
$ReadmeContent = @"
========================================================================
             FLIPKART OFFER SCRAPER — PORTABLE DESKTOP TOOL
========================================================================

NO INSTALLATION REQUIRED:
- No Node.js required.
- No Python required.
- Hostinger VPS Database connection is already built-in.

REQUIREMENTS:
1. Windows 10 or Windows 11 (64-bit).
2. Google Chrome installed (normal Google Chrome).
3. Working Internet connection.

HOW TO USE:
1. Double-click "Flipkart-Offer-Scraper.exe" (or "Run-Scraper.bat").
2. A normal Google Chrome window will open to Flipkart Seller Hub.
3. If not logged in:
   - Log in using your Flipkart Seller credentials.
   - Complete any OTP or CAPTCHA puzzle directly on your screen.
4. As soon as you reach the Flipkart Dashboard, the scraper will:
   - Automatically detect your login.
   - Sync session cookies to the VPS database.
   - Collect all ongoing Opted-In Offers.
   - Extract listings and push them directly to the Hostinger VPS PostgreSQL database.
5. Watch the progress in the console window.
6. When complete, all data is live on your web dashboard:
   https://scraper.youthnic.shop/

TROUBLESHOOTING:
- If Chrome doesn't open, ensure Google Chrome is installed from:
  https://www.google.com/chrome/
- If you see a database error, verify your internet connection.
- After logging in once, your session will be remembered so you won't need
  to log in again every time.
========================================================================
"@

Set-Content (Join-Path $TargetDir "README.txt") -Value $ReadmeContent -Encoding UTF8

# 8. Create Distribution ZIP File
Write-Host "[*] Creating distribution zip: $ZipFile..." -ForegroundColor Cyan
if (Test-Path $ZipFile) {
    Remove-Item $ZipFile -Force
}

Compress-Archive -Path "$TargetDir\*" -DestinationPath $ZipFile -CompressionLevel Optimal
$ZipSizeMb = [math]::Round((Get-Item $ZipFile).Length / 1MB, 2)

Write-Host "============================================================" -ForegroundColor Green
Write-Host " BUILD SUCCESSFUL!" -ForegroundColor Green
Write-Host " Package Directory: $TargetDir" -ForegroundColor Green
Write-Host " Distribution ZIP:  $ZipFile ($ZipSizeMb MB)" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
