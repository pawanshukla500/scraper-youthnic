# Smoke-test the PACKAGED desktop app on a real Windows machine (the release job runs this before publishing).
#   ./scripts/windows-smoke.ps1 -ZipPath .\Flipkart-Scraper-Worker-Windows.zip -ExpectedVersion 1.1.0
#
# What it proves that the Linux test-suite cannot:
#   - the zip unpacks to a runnable layout (shell exe, bundled node.exe, engine sources, version stamp, config)
#   - the secure store uses DPAPI for real (not the AES fallback)
#   - the actual WinForms shell starts the bundled engine, the engine serves its UI and API, runs supervised,
#     is not pinned to the placeholder database, and keeps API routes behind sign-in
#   - closing the shell's process tree frees the port
param(
  [Parameter(Mandatory = $true)][string]$ZipPath,
  [Parameter(Mandatory = $true)][string]$ExpectedVersion,
  [int]$Port = 48291,
  [int]$TimeoutSec = 120
)

$ErrorActionPreference = 'Stop'
$ExpectedVersion = $ExpectedVersion.TrimStart('v')

function Fail([string]$msg) { Write-Host "SMOKE FAIL: $msg" -ForegroundColor Red; throw "SMOKE FAIL: $msg" }
function Ok([string]$msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function StatusCodeOf($err) {
  try { return [int]$err.Exception.Response.StatusCode } catch { return 0 }
}

if (-not (Test-Path $ZipPath)) { Fail "zip not found: $ZipPath" }
$ZipPath = (Resolve-Path $ZipPath).Path
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Join-Path ([System.IO.Path]::GetTempPath()) ("fdw-smoke-" + [guid]::NewGuid().ToString('N'))
$proc = $null

try {
  Write-Host "[1/5] Unpack $ZipPath" -ForegroundColor Cyan
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $root)

  foreach ($rel in @('Flipkart-Scraper-Worker.exe', 'engine\runtime\node.exe', 'engine\src\server.js', 'engine\src\supervisor.js',
                     'engine\src\agent\secure-store.js', 'engine\src\ui\index.html', 'engine\src\ui\agent.js', 'version.json', 'worker-config.json')) {
    if (-not (Test-Path (Join-Path $root $rel))) { Fail "missing from package: $rel" }
  }
  Ok 'package layout'

  $ver = (Get-Content (Join-Path $root 'version.json') -Raw | ConvertFrom-Json).version
  if ($ver -ne $ExpectedVersion) { Fail "version.json says '$ver', expected '$ExpectedVersion'" }
  Ok "version.json = $ver"

  $cfgPath = Join-Path $root 'worker-config.json'
  $cfgText = Get-Content $cfgPath -Raw
  if ($cfgText -match 'Xchange4') { Fail 'worker-config.json contains a real secret' }
  $cfg = $cfgText | ConvertFrom-Json
  if ($cfg.version -ne $ExpectedVersion) { Fail "worker-config.json version '$($cfg.version)' != '$ExpectedVersion'" }
  if (-not $cfg.serverUrl) { Fail 'worker-config.json has no serverUrl' }
  # The smoke run must not reach out to GitHub for updates; only the extracted copy is changed.
  $cfg.autoUpdateCheck = $false
  $cfg.autoUpdate = $false
  ($cfg | ConvertTo-Json -Depth 20) | Set-Content -Path $cfgPath -Encoding UTF8
  Ok 'worker-config.json (stamped, no secrets, serverUrl present)'

  Write-Host "[2/5] DPAPI secure store, with the packaged node.exe" -ForegroundColor Cyan
  $node = Join-Path $root 'engine\runtime\node.exe'
  & $node (Join-Path $ScriptDir 'windows-smoke-dpapi.js') $root
  if ($LASTEXITCODE -ne 0) { Fail 'DPAPI round trip failed' }
  Ok 'DPAPI round trip'

  Write-Host "[3/5] Start the real shell: Flipkart-Scraper-Worker.exe" -ForegroundColor Cyan
  $existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($existing) { Fail "port $Port is already in use on this machine" }
  $proc = Start-Process -FilePath (Join-Path $root 'Flipkart-Scraper-Worker.exe') -WorkingDirectory $root -PassThru
  $base = "http://127.0.0.1:$Port"
  $status = $null
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { Fail "the shell exited early with code $($proc.ExitCode)" }
    try { $status = Invoke-RestMethod -Uri "$base/api/agent/status" -TimeoutSec 3; break } catch { Start-Sleep -Seconds 2 }
  }
  if (-not $status) { Fail "engine did not answer on $base within $TimeoutSec s" }
  Ok 'engine answers behind the shell'

  Write-Host "[4/5] Engine state" -ForegroundColor Cyan
  if (-not $status.success) { Fail 'status.success is false' }
  if ($status.agent.appVersion -ne $ExpectedVersion) { Fail "engine reports version '$($status.agent.appVersion)', expected '$ExpectedVersion'" }
  Ok "engine version $($status.agent.appVersion)"
  if ($status.agent.supervised -ne $true) { Fail 'engine is not running under its supervisor (restart after sign-in would not work)' }
  Ok 'running under the supervisor'
  if ($status.agent.databaseUrlPinned -ne $false) { Fail 'the shipped placeholder databaseUrl counts as pinned (the server grant would be ignored)' }
  Ok 'not pinned to the placeholder database (first run takes the database from the server grant)'

  $page = Invoke-WebRequest -Uri "$base/" -UseBasicParsing -TimeoutSec 10
  if ($page.StatusCode -ne 200 -or $page.Content -notmatch 'agent\.js' -or $page.Content -notmatch 'mp-session-grid') { Fail 'UI page is not the expected build' }
  $js = Invoke-WebRequest -Uri "$base/agent.js" -UseBasicParsing -TimeoutSec 10
  if ($js.StatusCode -ne 200 -or $js.Content -notmatch 'FdwAgentUi') { Fail 'agent.js not served' }
  Ok 'UI and agent.js served'

  $code = 0
  try { Invoke-WebRequest -Uri "$base/api/sessions" -UseBasicParsing -TimeoutSec 10 | Out-Null; $code = 200 } catch { $code = StatusCodeOf $_ }
  if ($code -ne 401) { Fail "/api/sessions without sign-in returned $code, expected 401" }
  Ok 'API stays behind sign-in (401 when signed out)'

  Write-Host "[5/5] Close the shell's process tree" -ForegroundColor Cyan
  & taskkill /PID $proc.Id /T /F | Out-Null
  $freed = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { $freed = $true; break }
  }
  if (-not $freed) { Fail "port $Port is still listening after taskkill /T (engine process leaked)" }
  Ok 'engine stopped with the shell; port released'
  $proc = $null

  Write-Host 'SMOKE PASS' -ForegroundColor Green
}
finally {
  if ($proc -and -not $proc.HasExited) { & taskkill /PID $proc.Id /T /F 2>$null | Out-Null }
  if (Test-Path $root) {
    if ($env:FDW_SMOKE_KEEP) { Write-Host "kept $root" } else { Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue }
  }
}
