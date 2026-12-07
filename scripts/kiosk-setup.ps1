# Setup PC kiosk Windows (backend di Render, frontend di Cloudflare Pages):
# install software, isi .env.kiosk, build print agent, uji printer, autostart.
# Jalankan lewat setup-kiosk.bat. Aman dijalankan ulang (mis. setelah git pull untuk build ulang).
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. "$PSScriptRoot\kiosk-env.ps1"
Set-Location $root

function Step([string]$text) { Write-Host "`n=== $text" -ForegroundColor Cyan }
function Install-App([string]$id, [string]$name) {
  Write-Host "Menginstall $name ..."
  winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements
  Update-Path
}

Step '1/6 Install software'
if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
  throw 'winget tidak ada. Install "App Installer" dari Microsoft Store, lalu jalankan ulang.'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Install-App 'OpenJS.NodeJS.LTS' 'Node.js' } else { Write-Host "Node.js sudah ada ($(node -v))" }
if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) { Install-App 'Cloudflare.cloudflared' 'cloudflared' } else { Write-Host 'cloudflared sudah ada' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js belum terbaca. Tutup jendela ini lalu jalankan setup-kiosk.bat sekali lagi.' }

Step '2/6 Konfigurasi .env.kiosk'
$envFile = Join-Path $root '.env.kiosk'
if (-not (Test-Path $envFile)) { Copy-Item (Join-Path $root '.env.kiosk.example') $envFile }
$ask = @(
  @('BACKEND_URL', 'Alamat backend Render (mis. https://cetakin-api.onrender.com)'),
  @('KIOSK_URL', 'Alamat frontend Cloudflare Pages (mis. https://cetakin.pages.dev)'),
  @('PRINT_AGENT_SECRET', 'PRINT_AGENT_SECRET (salin dari Render -> Environment)')
)
foreach ($a in $ask) {
  $current = Get-EnvValue $envFile $a[0]
  $isExample = $current -in @('', 'https://cetakin-api.onrender.com', 'https://cetakin.pages.dev')
  $prompt = if ($isExample) { $a[1] } else { "$($a[1]) [Enter = tetap $(if ($a[0] -eq 'PRINT_AGENT_SECRET') { '(tersimpan)' } else { $current })]" }
  $v = (Read-Host $prompt).Trim()
  if ($v) { Set-EnvValue $envFile $a[0] $v.TrimEnd('/') }
  elseif ($isExample) { throw "$($a[0]) wajib diisi. Jalankan setup-kiosk.bat lagi." }
}
if ((Get-EnvValue $envFile 'PRINT_AGENT_SECRET').Length -lt 32) { throw 'PRINT_AGENT_SECRET terlalu pendek. Salin persis dari Render.' }

Step '3/6 Install dependency (npm install)'
npm install
if ($LASTEXITCODE -ne 0) { throw 'npm install gagal' }

Step '4/6 Build print agent'
npm run build -w server
if ($LASTEXITCODE -ne 0) { throw 'Build gagal' }

Step '5/6 Uji printer'
Write-Host 'Pastikan printer sudah terpasang, bisa Print Test Page dari Windows, dan dijadikan printer DEFAULT.'
if ((Read-Host 'Cetak 1 halaman uji sekarang? (y/n)') -eq 'y') {
  node --env-file=.env.kiosk server\dist\print-agent.js --test
  if ($LASTEXITCODE -ne 0) { Write-Host 'Uji printer gagal. Cek driver / printer default.' -ForegroundColor Yellow }
}

Step '6/6 Autostart & daya'
if ((Read-Host 'Jalankan kiosk otomatis setiap Windows login? (y/n)') -eq 'y') {
  $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Cetakin Kiosk.lnk'
  $sc = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $sc.TargetPath = Join-Path $root 'start-kiosk.bat'
  $sc.WorkingDirectory = $root
  $sc.WindowStyle = 7
  $sc.Save()
  Write-Host "Shortcut dibuat: $lnk"
}
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
Write-Host 'Sleep & layar mati dimatikan (saat dicolok listrik).'

Write-Host "`nSetup selesai. Jalankan start-kiosk.bat untuk menyalakan kiosk." -ForegroundColor Green
