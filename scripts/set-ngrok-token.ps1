# Prompts for your ngrok authtoken (hidden input) and saves it in ngrok's own config file.
# The token is never printed. Get it at https://dashboard.ngrok.com/get-started/your-authtoken
# Run from anywhere:  & .\scripts\set-ngrok-token.ps1
$ngrok = (Get-Command ngrok -ErrorAction SilentlyContinue).Source
if (-not $ngrok) {
  $ngrok = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ngrok.exe -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ngrok) { throw 'ngrok not found. Install it with: winget install Ngrok.Ngrok' }

$secure = Read-Host 'Paste your ngrok authtoken (input is hidden), then press Enter' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $token) { Write-Host 'Nothing entered; nothing changed.'; return }

& $ngrok config add-authtoken $token | Out-Null
$ok = $LASTEXITCODE -eq 0
Remove-Variable token
if ($ok) { Write-Host 'Saved the ngrok authtoken. You can close this tab.' } else { Write-Host 'ngrok could not save the token.' }
