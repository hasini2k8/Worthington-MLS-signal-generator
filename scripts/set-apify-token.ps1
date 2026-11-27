# Prompts for the Apify API token (hidden input) and saves it as APIFY_TOKEN in .env.
# The token is never printed. Run from anywhere: & .\scripts\set-apify-token.ps1
$envFile = Join-Path (Split-Path $PSScriptRoot -Parent) '.env'
$secure = Read-Host 'Paste your Apify API token (input is hidden), then press Enter' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $token) { Write-Host 'Nothing entered; .env not changed.'; return }

$lines = if (Test-Path $envFile) { @(Get-Content $envFile) } else { @() }
if ($lines -match '^APIFY_TOKEN=') { $lines = $lines -replace '^APIFY_TOKEN=.*', "APIFY_TOKEN=$token" }
else { $lines += "APIFY_TOKEN=$token" }
[IO.File]::WriteAllLines($envFile, [string[]]$lines, (New-Object Text.UTF8Encoding $false))
Remove-Variable token
Write-Host 'Saved APIFY_TOKEN to .env. You can close this tab.'
