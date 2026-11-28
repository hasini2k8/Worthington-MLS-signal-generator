# Sets the MLS generator's secrets on Fly.io. Run it yourself:  & .\scripts\set-fly-secrets.ps1
# - SIGNAL_GENERATOR_ASSIGN_SECRET: a new random value made here (32 bytes, base64url). It is printed
#   once at the end so you can give it, privately, to whoever configures Worthington.
# - REALTOR_CA_APIFY_TOKEN: you paste your Apify token at the prompt (input is hidden).
# Values go straight from this shell to Fly; they are not written to any file.
param([string]$App = 'worthington-mls-generator')
$ErrorActionPreference = 'Stop'
$fly = Join-Path $env:USERPROFILE '.fly\bin\flyctl.exe'
if (-not (Test-Path $fly)) { throw "flyctl not found at $fly" }

$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$secret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')

$secure = Read-Host 'Paste your Apify token (https://console.apify.com/settings/integrations)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
if ([string]::IsNullOrWhiteSpace($token)) { throw 'No Apify token entered; nothing was changed.' }

& $fly secrets set --stage --app $App "SIGNAL_GENERATOR_ASSIGN_SECRET=$secret" "REALTOR_CA_APIFY_TOKEN=$($token.Trim())"
if ($LASTEXITCODE -ne 0) { throw 'flyctl could not set the secrets.' }

Write-Host ''
Write-Host 'Secrets set on Fly.' -ForegroundColor Green
Write-Host 'Assign secret for Worthington (share privately, it will not be shown again):'
Write-Host $secret -ForegroundColor Yellow
