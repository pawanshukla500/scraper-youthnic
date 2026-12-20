# Build script to generate the self-contained Flipkart Scraper Desktop Worker Tool & Distribution ZIP
#   .\build-desktop-worker.ps1 -Version 1.2.0
param(
    [string]$Version = "1.0.0",
    [switch]$RequireInstaller
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$TargetDir = Join-Path $ScriptDir "Flipkart-Scraper-Worker-Tool"
$Version = $Version.TrimStart('v')
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid -Version '$Version' (expected 1.2.3)" }
$ZipFile = Join-Path $ScriptDir "Flipkart-Scraper-Worker-Windows-v$Version.zip"
# Stable name: the web app's /download/desktop-worker/zip and the auto-updater look for exactly this asset.
$GenericZip = Join-Path $ScriptDir "Flipkart-Scraper-Worker-Windows.zip"

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   BUILDING FLIPKART SCRAPER DESKTOP WORKER PACKAGE         " -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

# 1. Clean old package directory
if (Test-Path $TargetDir) {
    Write-Host "[*] Cleaning old package directory..." -ForegroundColor Yellow
    Remove-Item $TargetDir -Recurse -Force
}

$RuntimeDir = Join-Path $TargetDir "engine\runtime"
$SrcDir = Join-Path $TargetDir "engine\src"
$DataDir = Join-Path $TargetDir "data\chrome-seller-profile"
$RecallProfileDir = Join-Path $TargetDir "data\chrome-recall-profile"
$ActiveProfileDir = Join-Path $TargetDir "data\chrome-active-listings-profile"
$DownloadsDir = Join-Path $TargetDir "data\downloads"
$SessionsDir = Join-Path $TargetDir "data\sessions"
$StagingOffersDir = Join-Path $TargetDir "data\staging\offers"
$StagingPricesDir = Join-Path $TargetDir "data\staging\prices"

New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
New-Item -ItemType Directory -Path $SrcDir -Force | Out-Null
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
New-Item -ItemType Directory -Path $RecallProfileDir -Force | Out-Null
New-Item -ItemType Directory -Path $ActiveProfileDir -Force | Out-Null
New-Item -ItemType Directory -Path $DownloadsDir -Force | Out-Null
New-Item -ItemType Directory -Path $SessionsDir -Force | Out-Null
New-Item -ItemType Directory -Path $StagingOffersDir -Force | Out-Null
New-Item -ItemType Directory -Path $StagingPricesDir -Force | Out-Null

# 2. Compile Native Windows Desktop Application (.exe)
Write-Host "[*] Compiling Flipkart-Scraper-Worker.exe with .NET WinForms GUI..." -ForegroundColor Cyan
$CscPath = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$SourceCs = Join-Path $ScriptDir "desktop-worker\FlipkartScraperDesktopApp.cs"
$TargetExe = Join-Path $TargetDir "Flipkart-Scraper-Worker.exe"

& $CscPath /target:winexe /optimize+ /platform:anycpu /r:System.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Data.dll /r:System.Web.Extensions.dll /out:$TargetExe $SourceCs
if ($LASTEXITCODE -ne 0) {
    throw "CSC compilation failed with code $LASTEXITCODE"
}
Write-Host "    [+] Compiled Flipkart-Scraper-Worker.exe successfully!" -ForegroundColor Green

# 3. Copy Portable Node.js Runtime
Write-Host "[*] Bundling portable Node.js runtime into engine\runtime\node.exe..." -ForegroundColor Cyan
$SystemNode = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $SystemNode)) {
    $SystemNode = (Get-Command node).Source
}
Copy-Item $SystemNode (Join-Path $RuntimeDir "node.exe") -Force
Write-Host "    [+] Copied node.exe ($([math]::Round((Get-Item (Join-Path $RuntimeDir 'node.exe')).Length / 1MB, 1)) MB)" -ForegroundColor Green

# 4. Copy Desktop Worker Source Code
Write-Host "[*] Copying desktop-worker source code to engine\src..." -ForegroundColor Cyan
Copy-Item (Join-Path $ScriptDir "desktop-worker\src\*") $SrcDir -Recurse -Force
# version.json (replaced on every update) + a fresh worker-config.json from the committed example.
# The gitignored per-PC desktop-worker\worker-config.json is never packaged.
$SystemNodeForStamp = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $SystemNodeForStamp)) { $SystemNodeForStamp = (Get-Command node).Source }
& $SystemNodeForStamp (Join-Path $ScriptDir "scripts\stamp-release-version.js") $Version $TargetDir
if ($LASTEXITCODE -ne 0) { throw "Version stamping failed" }

# 5. Copy Workspace Scraper Source Modules (offers-list, offer-details, etc.)
Write-Host "[*] Copying root scraper helper modules..." -ForegroundColor Cyan
$TargetRootSrc = Join-Path $TargetDir "src"
New-Item -ItemType Directory -Path $TargetRootSrc -Force | Out-Null
Copy-Item (Join-Path $ScriptDir "src\*") $TargetRootSrc -Recurse -Force

# 6. Copy node_modules
Write-Host "[*] Copying node_modules to engine\node_modules..." -ForegroundColor Cyan
$SourceModules = Join-Path $ScriptDir "node_modules"
$TargetModules = Join-Path $TargetDir "engine\node_modules"
Copy-Item $SourceModules $TargetModules -Recurse -Force
Write-Host "    [+] node_modules copied cleanly." -ForegroundColor Green

# 7. Create Run-Desktop-Worker.bat as alternate launcher
$BatContent = @"
@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Flipkart Scraper Desktop Worker

if not exist "engine\runtime\node.exe" (
    echo [ERROR] Bundled engine missing! Please unzip the full folder.
    pause
    exit /b 1
)

echo.
echo ============================================================
echo   Starting Flipkart Scraper Desktop Worker...
echo ============================================================
echo.

"engine\runtime\node.exe" "engine\src\server.js"

echo.
pause
"@

Set-Content (Join-Path $TargetDir "Run-Desktop-Worker.bat") -Value $BatContent -Encoding ASCII

# 8. Create README.txt for employees
$ReadmeContent = @"
========================================================================
       FLIPKART SCRAPER DESKTOP WORKER — PORTABLE EDITION
========================================================================

WHAT THIS TOOL DOES:
- Offloads heavy browser scraping from Hostinger VPS to this PC.
- Scrapes Flipkart Opted-In Offers and downloads listing files.
- Scrapes live Flipkart customer selling prices for all catalog items.
- Automatically pushes all scraped data into Hostinger VPS PostgreSQL.
- Includes automated background scheduler & GitHub Releases auto-updater!

NO INSTALLATION REQUIRED:
- No Node.js required (portable runtime is bundled).
- No Python required.
- Sign in once with your web-dashboard ADMIN account: the server then provisions database access, marketplace logins and schedules automatically.

REQUIREMENTS:
1. Windows 10 or Windows 11 (64-bit).
2. Google Chrome or Microsoft Edge (native pre-installed Windows browser).
3. Internet connection.

HOW TO USE:
1. Double-click "Flipkart-Scraper-Worker.exe".
2. The Desktop Dashboard window will open with a System Tray icon.
3. First-Time Setup:
   - Sign in with your web-dashboard admin e-mail and password.
   - The app logs in to Flipkart/Amazon/Myntra automatically like a human.
   - If a marketplace asks for an OTP / CAPTCHA the app opens a visible browser:
     complete it once - the cookies are kept and reused for all later runs.
4. Manual Triggers:
   - Click "Start Offer Scrape" to scrape Flipkart seller promotions.
   - Click "Start Price Scrape" to scrape customer product selling prices.
   - Click "Run Full Pipeline" to run both sequentially.
5. Automated Triggers (Scheduler):
   - Go to the "Auto Scheduler" tab.
   - Set your preferred daily times (e.g. Offers at 09:00 AM, Prices at 11:00 AM).
   - Leave the application running; it will execute automatically every day.
6. GitHub Releases & Updates:
   - When a new release is posted on GitHub, the app detects it automatically.
   - Click "Update & Restart" to download and install new features seamlessly.

All data is live on your Hostinger VPS Web Dashboard:
https://scraper.youthnic.shop/
========================================================================
"@

Set-Content (Join-Path $TargetDir "README.txt") -Value $ReadmeContent -Encoding UTF8

# 9. Create 100% Standard Windows Explorer Compatible Distribution ZIP Files
Write-Host "[*] Creating standard Windows Explorer-compliant distribution zip: $ZipFile..." -ForegroundColor Cyan
if (Test-Path $ZipFile) { Remove-Item $ZipFile -Force }
if (Test-Path $GenericZip) { Remove-Item $GenericZip -Force }

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($TargetDir, $ZipFile, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Copy-Item $ZipFile $GenericZip -Force

$ZipSizeMb = [math]::Round((Get-Item $ZipFile).Length / 1MB, 2)
Write-Host "    [+] Created standard Windows ZIP: $ZipFile ($ZipSizeMb MB)" -ForegroundColor Green

# 10. Compile Single-File Standalone Windows Setup Installer (.exe)
Write-Host "[*] Compiling standalone Windows Setup Installer (Flipkart-Scraper-Worker-Setup.exe)..." -ForegroundColor Cyan
$InstallerCs = Join-Path $ScriptDir "desktop-worker\Installer\FlipkartWorkerInstaller.cs"
$InstallerExe = Join-Path $ScriptDir "Flipkart-Scraper-Worker-Setup.exe"
if (Test-Path $InstallerExe) { Remove-Item $InstallerExe -Force }

# Each argument is a single PowerShell string. Do NOT wrap them in backtick-escaped quotes: PowerShell 7 passes
# those quote characters through literally and csc then reads "/res:..." as a source file name (CS2001).
# PowerShell adds quoting itself when a path contains spaces.
$resArg = "/res:$ZipFile,PackagePayload"
$outArg = "/out:$InstallerExe"
& $CscPath /target:winexe /optimize+ /platform:anycpu /r:System.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll $resArg $outArg $InstallerCs
if ($LASTEXITCODE -eq 0) {
    $SetupSizeMb = [math]::Round((Get-Item $InstallerExe).Length / 1MB, 2)
    Write-Host "    [+] Built standalone installer: $InstallerExe ($SetupSizeMb MB)" -ForegroundColor Green
} else {
    if ($RequireInstaller) { throw "Installer compilation failed" }
    Write-Host "    [-] Warning: Installer compilation failed, but ZIP packages are ready." -ForegroundColor Yellow
}

Write-Host "============================================================" -ForegroundColor Green
Write-Host " BUILD SUCCESSFUL!" -ForegroundColor Green
Write-Host " Package Directory: $TargetDir" -ForegroundColor Green
Write-Host " Setup Installer:   $InstallerExe" -ForegroundColor Green
Write-Host " Distribution ZIP:  $ZipFile ($ZipSizeMb MB)" -ForegroundColor Green
Write-Host " Generic ZIP:       $GenericZip ($ZipSizeMb MB)" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
