# Starts the MLS generator and an ngrok tunnel on your fixed ngrok domain, in the background.
# Safe to run more than once: anything already running is left alone. Logs go to data/logs/.
#   & .\scripts\start-local-host.ps1 -Domain your-name.ngrok-free.dev
# Needs: Node, ngrok with your authtoken saved (scripts/set-ngrok-token.ps1), and .env filled in.
param(
  [Parameter(Mandatory = $true)][string]$Domain,
  [int]$Port = 8791
)
$repo = Split-Path $PSScriptRoot -Parent
$logs = Join-Path $repo 'data\logs'
New-Item -ItemType Directory -Force $logs | Out-Null

$node = (Get-Command node -ErrorAction Stop).Source
$ngrok = (Get-Command ngrok -ErrorAction SilentlyContinue).Source
if (-not $ngrok) {
  $ngrok = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ngrok.exe -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ngrok) { throw 'ngrok not found. Install it with: winget install Ngrok.Ngrok' }

if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process $node -ArgumentList 'src/signal/index.js' -WorkingDirectory $repo -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logs 'generator.out.log') -RedirectStandardError (Join-Path $logs 'generator.log')
}
if (-not (Get-Process ngrok -ErrorAction SilentlyContinue)) {
  Start-Process $ngrok -ArgumentList 'http', "--url=$Domain", "$Port", '--log', (Join-Path $logs 'ngrok.log') -WindowStyle Hidden
}
