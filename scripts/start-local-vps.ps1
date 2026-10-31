[CmdletBinding()]
param(
  [string]$VpsHost = '200.141.1.119',
  [string]$VpsUser = 'root',
  [string]$SshKey = (Join-Path $env:USERPROFILE '.ssh\flipkart_do'),
  [int]$DatabasePort = 15432,
  [int]$AppPort = 8080,
  [switch]$Headful,
  [switch]$SmokeTest,
  [switch]$Background,
  [switch]$PreviewAuth
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$remote = "${VpsUser}@${VpsHost}"
$tunnelProcess = $null

function Test-LocalPort {
  param([int]$Port)
  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $attempt = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    return $attempt.AsyncWaitHandle.WaitOne(250) -and $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Convert-LocalDatabaseUrl {
  param([string]$Value, [int]$Port)
  if ([string]::IsNullOrWhiteSpace($Value)) { return $Value }
  $pattern = '^((?:postgres(?:ql)?):\/\/(?:[^@\/]*@)?)(localhost|127\.0\.0\.1)(?::\d+)?(\/.*)$'
  if ($Value -match $pattern) {
    return $matches[1] + '127.0.0.1:' + $Port + $matches[3]
  }
  return $Value
}

function Import-DotEnvText {
  param([string[]]$Lines)
  foreach ($line in $Lines) {
    if ($line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { continue }
    $name = $matches[1]
    $value = $matches[2].Trim()
    if ($value.Length -ge 2 -and
        (($value.StartsWith('"') -and $value.EndsWith('"')) -or
         ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $quote = $value.Substring(0, 1)
      $value = $value.Substring(1, $value.Length - 2)
      if ($quote -eq '"') {
        $value = $value.Replace('\n', "`n").Replace('\r', "`r")
      }
    }
    [Environment]::SetEnvironmentVariable($name, $value, 'Process')
  }
}

if (-not (Test-Path -LiteralPath $SshKey)) {
  throw "SSH key not found: $SshKey"
}
if (-not (Get-Command ssh.exe -ErrorAction SilentlyContinue)) {
  throw 'Windows OpenSSH client (ssh.exe) is required.'
}
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
  throw 'Node.js 20 or newer is required.'
}
if (-not (Test-Path (Join-Path $projectRoot 'node_modules'))) {
  throw 'Root dependencies are missing. Run npm install first.'
}

Write-Host 'Loading the current Hostinger configuration into this process...'
$remoteEnv = @(& ssh.exe -i $SshKey -o BatchMode=yes -o ConnectTimeout=12 $remote 'cat /opt/flipkart-scraper/.env')
if ($LASTEXITCODE -ne 0 -or $remoteEnv.Count -eq 0) {
  throw 'Could not read /opt/flipkart-scraper/.env over SSH.'
}
Import-DotEnvText -Lines $remoteEnv

if (Test-LocalPort -Port $DatabasePort) {
  $listener = Get-NetTCPConnection -LocalPort $DatabasePort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  $ownerName = if ($listener) {
    (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
  } else { $null }
  if ($ownerName -ne 'ssh') {
    throw "Local port $DatabasePort is already in use by $ownerName. Choose another -DatabasePort."
  }
  Write-Host "Reusing the existing SSH tunnel on port $DatabasePort."
} else {
  Write-Host "Opening Hostinger PostgreSQL tunnel on 127.0.0.1:$DatabasePort..."
  $sshArguments = @(
    '-i', ('"' + $SshKey + '"'),
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=60',
    '-L', "${DatabasePort}:127.0.0.1:5432",
    $remote
  )
  $tunnelProcess = Start-Process -FilePath 'ssh.exe' -ArgumentList $sshArguments -PassThru -WindowStyle Hidden
  $deadline = (Get-Date).AddSeconds(12)
  while (-not (Test-LocalPort -Port $DatabasePort)) {
    if ($tunnelProcess.HasExited) {
      throw 'The SSH database tunnel exited before it became ready.'
    }
    if ((Get-Date) -ge $deadline) {
      throw 'Timed out waiting for the SSH database tunnel.'
    }
    Start-Sleep -Milliseconds 250
  }
}

$env:DATABASE_URL = Convert-LocalDatabaseUrl -Value $env:DATABASE_URL -Port $DatabasePort
$env:OFFER_DATABASE_URL = Convert-LocalDatabaseUrl -Value $env:OFFER_DATABASE_URL -Port $DatabasePort
$env:PRICE_DATABASE_URL = Convert-LocalDatabaseUrl -Value $env:PRICE_DATABASE_URL -Port $DatabasePort
$env:OFFICE_DATABASE_URL = ''
$env:NODE_ENV = 'development'
$env:LOCAL_DEV_SAFE_MODE = 'true'
$env:PORT = [string]$AppPort
$env:BIND_HOST = '127.0.0.1'
$env:APP_PUBLIC_URL = "http://127.0.0.1:$AppPort"
$env:COOKIE_SECURE = 'false'
$env:ENABLE_DAILY_CRON = 'false'
$env:ENABLE_PRICE_CRON = 'false'
$env:ENABLE_PRICE_SYNC_CRON = 'false'
$env:ENABLE_AMAZON_CRON = 'false'
$env:AUTO_RESUME_ON_BOOT = 'false'
$env:AUTO_RESUME_INCOMPLETE = 'false'
$env:ADMIN_RESET_PASSWORD = 'false'
$env:LOCAL_DEV_PREVIEW_AUTH = if ($PreviewAuth) { 'true' } else { 'false' }
$env:PRICE_WORKERS = '1'
$env:PRICE_WORKERS_MAX = '1'
$env:FORCE_PRICE_WORKERS = 'true'
$env:PUPPETEER_SKIP_DOWNLOAD = 'false'
$env:SCRAPER_HEADLESS = if ($Headful) { 'false' } else { 'true' }

$chromeCandidates = @(
  'C:\Program Files\Google\Chrome\Application\chrome.exe',
  'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
)
$chrome = $chromeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($chrome) { $env:PUPPETEER_EXECUTABLE_PATH = $chrome }

Write-Host ''
Write-Host "Local dashboard: http://127.0.0.1:$AppPort"
Write-Host 'Safe mode: automatic scrapes, migrations, seeds, resume, and DB sync are disabled.'
Write-Host 'Press Ctrl+C to stop the app and the tunnel opened by this command.'
Write-Host ''

Push-Location $projectRoot
try {
  if ($Background) {
    if (Test-LocalPort -Port $AppPort) {
      throw "Local app port $AppPort is already in use. Choose another -AppPort."
    }
    $appProcess = Start-Process -FilePath 'node.exe' -ArgumentList 'src/index.js' `
      -WorkingDirectory $projectRoot -PassThru -WindowStyle Hidden
    $deadline = (Get-Date).AddSeconds(30)
    $health = $null
    while (-not $health) {
      if ($appProcess.HasExited) {
        throw "Application exited with code $($appProcess.ExitCode) before the health check passed."
      }
      if ((Get-Date) -ge $deadline) {
        throw 'Timed out waiting for the local /healthz endpoint.'
      }
      try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$AppPort/healthz" -TimeoutSec 2
      } catch {
        Start-Sleep -Milliseconds 300
      }
    }
    if ($health.ok -ne $true) { throw 'The local /healthz response was not healthy.' }
    Write-Host "Background app started (PID $($appProcess.Id))."
    # Deliberately leave a newly opened tunnel running for the background app.
    $tunnelProcess = $null
  } elseif ($SmokeTest) {
    if (Test-LocalPort -Port $AppPort) {
      throw "Local app port $AppPort is already in use. Choose another -AppPort."
    }
    $databaseProbe = @'
const { Client } = require('pg');
(async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    await client.query('SELECT 1');
    console.log('Hostinger PostgreSQL tunnel: OK');
  } finally {
    await client.end().catch(() => {});
  }
})().catch((error) => {
  console.error(`Hostinger PostgreSQL tunnel: ${error.code || 'ERROR'} ${error.message}`);
  process.exit(1);
});
'@
    $databaseProbe | & node.exe -
    if ($LASTEXITCODE -ne 0) { throw 'The Hostinger PostgreSQL read-only probe failed.' }
    $appProcess = Start-Process -FilePath 'node.exe' -ArgumentList 'src/index.js' `
      -WorkingDirectory $projectRoot -PassThru -WindowStyle Hidden
    try {
      $deadline = (Get-Date).AddSeconds(30)
      $health = $null
      while (-not $health) {
        if ($appProcess.HasExited) {
          throw "Application exited with code $($appProcess.ExitCode) before the health check passed."
        }
        if ((Get-Date) -ge $deadline) {
          throw 'Timed out waiting for the local /healthz endpoint.'
        }
        try {
          $health = Invoke-RestMethod -Uri "http://127.0.0.1:$AppPort/healthz" -TimeoutSec 2
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if ($health.ok -ne $true) { throw 'The local /healthz response was not healthy.' }
      $login = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$AppPort/login" -TimeoutSec 5
      if ($login.StatusCode -ne 200) { throw "The login page returned HTTP $($login.StatusCode)." }
      Write-Host "Smoke test passed: /healthz OK, /login HTTP $($login.StatusCode)."
    } finally {
      if ($appProcess -and -not $appProcess.HasExited) {
        Stop-Process -Id $appProcess.Id -Force
      }
    }
  } else {
    & node.exe src/index.js
    if ($LASTEXITCODE -ne 0) { throw "Application exited with code $LASTEXITCODE" }
  }
} finally {
  Pop-Location
  if ($tunnelProcess -and -not $tunnelProcess.HasExited) {
    Stop-Process -Id $tunnelProcess.Id -Force
  }
}
