#Requires -Version 5.1
<#
.SYNOPSIS
  Build a portable Windows folder that runs WITHOUT installing Node.js.

.DESCRIPTION
  Output: dist\FlipkartOfferScraper-portable\
    runtime\   = portable Node 20
    app\       = application + node_modules (Chrome NOT bundled — uses system Chrome)
    Start.bat / Stop.bat / Configure.bat / README.txt

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-portable.ps1
#>

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$Out = Join-Path $Root "dist\FlipkartOfferScraper-portable"
$NodeVer = "v20.18.1"
$NodeZipName = "node-$NodeVer-win-x64.zip"
$NodeUrl = "https://nodejs.org/dist/$NodeVer/$NodeZipName"
$CacheDir = Join-Path $Root "dist\.cache"
$NodeZip = Join-Path $CacheDir $NodeZipName

Write-Host ""
Write-Host " Building portable package (Node $NodeVer bundled)..." -ForegroundColor Cyan
Write-Host " Output: $Out"
Write-Host ""

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force -Path $Out | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Out "app") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Out "runtime") | Out-Null

# --- Download portable Node if needed ---
if (-not (Test-Path $NodeZip)) {
  Write-Host " Downloading $NodeUrl ..."
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $NodeUrl -OutFile $NodeZip -UseBasicParsing
}

Write-Host " Extracting Node.js runtime..."
$ExtractTmp = Join-Path $CacheDir "node-extract"
if (Test-Path $ExtractTmp) { Remove-Item -Recurse -Force $ExtractTmp }
Expand-Archive -Path $NodeZip -DestinationPath $ExtractTmp -Force
$NodeDir = Get-ChildItem $ExtractTmp -Directory | Select-Object -First 1
Copy-Item -Path (Join-Path $NodeDir.FullName "*") -Destination (Join-Path $Out "runtime") -Recurse -Force

# --- Copy app sources ---
Write-Host " Copying application files..."
$copyItems = @(
  "src",
  "public",
  "migrations",
  "package.json",
  "package-lock.json",
  ".env.example"
)
foreach ($item in $copyItems) {
  $src = Join-Path $Root $item
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination (Join-Path $Out "app\$item") -Recurse -Force
  }
}

# Only ship the scripts the portable package needs
$AppScripts = Join-Path $Out "app\scripts"
New-Item -ItemType Directory -Force -Path $AppScripts | Out-Null
foreach ($s in @("run-migration.js", "clear-scrape-data.js", "start-team.bat", "start-team.ps1")) {
  $p = Join-Path $Root "scripts\$s"
  if (Test-Path $p) { Copy-Item $p (Join-Path $AppScripts $s) -Force }
}

# Kit launchers
Copy-Item (Join-Path $Root "portable-kit\*") $Out -Force

# --- npm install inside package (skip Chromium download) ---
Write-Host " Installing npm dependencies into package (no Chromium download)..."
$NodeExe = Join-Path $Out "runtime\node.exe"
$NpmCli = Join-Path $Out "runtime\node_modules\npm\bin\npm-cli.js"
if (-not (Test-Path $NpmCli)) {
  # Official win-x64 zip includes npm.cmd
  $NpmCmd = Join-Path $Out "runtime\npm.cmd"
} else {
  $NpmCmd = $null
}

$env:PUPPETEER_SKIP_DOWNLOAD = "true"
Push-Location (Join-Path $Out "app")
try {
  if (Test-Path (Join-Path $Out "runtime\npm.cmd")) {
    & (Join-Path $Out "runtime\npm.cmd") "ci" "--omit=dev" --no-fund --no-audit
  } else {
    & $NodeExe $NpmCli "ci" "--omit=dev" --no-fund --no-audit
  }
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with code $LASTEXITCODE" }
} finally {
  Pop-Location
}

# Prefer example env (never copy secrets from build machine .env)
$EnvExample = Join-Path $Out "app\.env.example"
$EnvOut = Join-Path $Out "app\.env"
if (Test-Path $EnvExample) {
  Copy-Item $EnvExample $EnvOut -Force
}

# Write a short version stamp
@"
built=$(Get-Date -Format o)
node=$NodeVer
host=$env:COMPUTERNAME
"@ | Set-Content -Path (Join-Path $Out "BUILD.txt") -Encoding UTF8

Write-Host ""
Write-Host " DONE" -ForegroundColor Green
Write-Host " Package folder:"
Write-Host "   $Out"
Write-Host ""
Write-Host " Next:"
Write-Host "   1. Zip that folder and share on USB / LAN"
Write-Host "   2. On any PC: Configure.bat then Start.bat"
Write-Host "   3. Teammates open http://HOST-LAN-IP:8080"
Write-Host ""
Write-Host " Requirements on target PC: Windows 64-bit + Google Chrome + LAN Postgres"
Write-Host ""
