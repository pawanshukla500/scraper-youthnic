# Same-LAN share only (no public internet tunnel)
# Usage: powershell -ExecutionPolicy Bypass -File scripts/start-team.ps1

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

Write-Host ""
Write-Host " Flipkart Offer Scraper — Same LAN only" -ForegroundColor Yellow
Write-Host " Not public. Only devices on your Wi-Fi / office network." -ForegroundColor Green
Write-Host ""

# Allow inbound 8080 if missing
$rule = Get-NetFirewallRule -DisplayName "Flipkart Offer Scraper 8080" -ErrorAction SilentlyContinue
if (-not $rule) {
  try {
    New-NetFirewallRule -DisplayName "Flipkart Offer Scraper 8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow | Out-Null
    Write-Host "Firewall rule added for port 8080"
  } catch {
    Write-Host "Could not add firewall rule (run as Admin if teammates cannot connect)" -ForegroundColor DarkYellow
  }
}

$inUse = Get-NetTCPConnection -LocalPort 8080 -ErrorAction SilentlyContinue
if (-not $inUse) {
  Start-Process -FilePath "node" -ArgumentList "src/index.js" -WorkingDirectory (Get-Location) -WindowStyle Normal
  Start-Sleep -Seconds 2
} else {
  Write-Host "App already running on :8080"
}

$ips = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
  Select-Object -ExpandProperty IPAddress -Unique

Write-Host ""
Write-Host " Share these URLs with teammates on the SAME network:" -ForegroundColor Cyan
foreach ($ip in $ips) {
  Write-Host "   http://${ip}:8080" -ForegroundColor White
}
Write-Host ""
Write-Host " They open the link → Register / Login. Your PC must stay on."
Write-Host ""
