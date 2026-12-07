# Nyalakan PC kiosk: Cloudflare Tunnel -> print agent (port 4100) -> browser layar penuh ke Cloudflare Pages.
# Backend & database ada di Render; PC ini hanya mencetak.
# Tunnel tetap: bila service "cloudflared" terpasang, PRINT_AGENT_PUBLIC_URL di .env.kiosk dipakai apa adanya.
# Tanpa service: quick tunnel *.trycloudflare.com, alamatnya baru tiap start dan dilaporkan agen ke backend.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path $PSScriptRoot -Parent
. "$PSScriptRoot\kiosk-env.ps1"
Set-Location $root
Update-Path

$envFile = Join-Path $root '.env.kiosk'
if (-not (Test-Path $envFile)) { throw '.env.kiosk belum ada. Jalankan setup-kiosk.bat dulu.' }
$port = Get-EnvValue $envFile 'PRINT_AGENT_PORT' '4100'
$backend = Get-EnvValue $envFile 'BACKEND_URL'
$kioskUrl = Get-EnvValue $envFile 'KIOSK_URL'
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force $logs | Out-Null

function Wait-Http([string]$url, [int]$seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    try { if ((Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 10).StatusCode -eq 200) { return $true } } catch {}
    Start-Sleep 1
  }
  return $false
}

if (-not (Test-Path 'server\dist\print-agent.js')) {
  Write-Host 'Print agent belum di-build, build dulu...'
  npm run build -w server
  if ($LASTEXITCODE -ne 0) { throw 'Build gagal' }
}

# Matikan agen lama (start-kiosk dijalankan ulang) agar alamat tunnel baru terpakai
Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }

Write-Host 'Menyalakan tunnel Cloudflare...'
$service = Get-Service cloudflared -ErrorAction SilentlyContinue
if ($service) {
  if ($service.Status -ne 'Running') { Start-Service cloudflared }
  $url = Get-EnvValue $envFile 'PRINT_AGENT_PUBLIC_URL'
  if (-not $url) { throw 'Service cloudflared terpasang: isi PRINT_AGENT_PUBLIC_URL di .env.kiosk dengan alamat tunnel tetap.' }
} else {
  Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
  $tlog = Join-Path $logs 'tunnel.log'
  Remove-Item $tlog -ErrorAction SilentlyContinue
  Start-Process cloudflared -ArgumentList 'tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$port" `
    -RedirectStandardError $tlog -RedirectStandardOutput (Join-Path $logs 'tunnel.out.log') -WindowStyle Hidden
  $url = $null
  for ($i = 0; $i -lt 60 -and -not $url; $i++) {
    Start-Sleep 1
    try { $m = [regex]::Match((Get-Content $tlog -Raw -ErrorAction Stop), 'https://[a-z0-9-]+\.trycloudflare\.com'); if ($m.Success) { $url = $m.Value } } catch {}
  }
  if (-not $url) { throw "Tunnel gagal (cek koneksi internet). Log: $tlog" }
}
Write-Host "Alamat print agent: $url" -ForegroundColor Green

Write-Host 'Menyalakan print agent (jendela "Cetakin Print Agent", jangan ditutup)...'
$env:PRINT_AGENT_PUBLIC_URL = $url # menimpa nilai kosong di .env.kiosk
Start-Process cmd.exe -ArgumentList '/k', 'title Cetakin Print Agent && node --env-file=.env.kiosk server\dist\print-agent.js' -WorkingDirectory $root -WindowStyle Minimized
if (-not (Wait-Http "http://127.0.0.1:$port/health" 30)) { throw 'Print agent tidak menyala. Buka jendela "Cetakin Print Agent" untuk melihat error-nya.' }

Write-Host 'Menunggu backend Render (paket gratis bisa butuh ~1 menit untuk bangun)...'
if (-not (Wait-Http "$backend/api/health" 120)) { Write-Host "Backend $backend belum merespons. Kiosk tetap dibuka; cek Render bila terus gagal." -ForegroundColor Yellow }

$browser = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) { throw "Chrome/Edge tidak ditemukan. Buka $kioskUrl secara manual." }
# Profil browser terpisah supaya mode kiosk tidak bentrok dengan Chrome yang sedang dipakai. Keluar: Alt+F4.
Start-Process $browser -ArgumentList '--kiosk', $kioskUrl, '--edge-kiosk-type=fullscreen', "--user-data-dir=$env:LOCALAPPDATA\CetakinKiosk", '--no-first-run', '--disable-pinch', '--overscroll-history-navigation=0'
Write-Host "Kiosk berjalan. Admin: $kioskUrl/admin" -ForegroundColor Green
