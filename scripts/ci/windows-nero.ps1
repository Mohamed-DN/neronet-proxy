# tools/nero.ps1 with the PowerShell that every Windows has, 5.1, and a key made by Windows itself. The runner has no TPM, so
# this also tries the way for a PC without one.
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:RUNNER_TEMP 'nero'
$null = New-Item -ItemType Directory -Force $work
$env:LOCALAPPDATA = Join-Path $work 'appdata'
$log = Join-Path $work 'server.log'
$address = 'https://localhost:7644'

$cert = New-SelfSignedCertificate -DnsName localhost -CertStoreLocation Cert:\LocalMachine\My -KeyExportPolicy Exportable
$password = ConvertTo-SecureString 'trial' -AsPlainText -Force
$null = Export-PfxCertificate -Cert $cert -FilePath "$work\server.pfx" -Password $password
$null = Export-Certificate -Cert $cert -FilePath "$work\server.cer"
$null = Import-Certificate -FilePath "$work\server.cer" -CertStoreLocation Cert:\LocalMachine\Root

function Invoke-Nero {
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\nero.ps1 @args 2>&1 | Out-String
  Write-Host "> nero.ps1 $args`n$out"
  @{ code = $LASTEXITCODE; out = $out }
}
function Assert([bool]$holds, [string]$what) { if (-not $holds) { throw "not so: $what" } }

$server = Start-Process node -ArgumentList 'scripts/ci/windows-nero.mjs', "$work\server.pfx", '7644', $log -PassThru -NoNewWindow
try {
  foreach ($i in 1..60) { if ((Test-Path $log) -and (Get-Content $log -Raw) -match 'ready') { break }; Start-Sleep -Milliseconds 500 }
  $a = Invoke-Nero connect $address
  Assert ($a.code -eq 0) 'it connects'
  $said = Get-Content $log -Raw
  Assert ($said -match '(?m)^words (.+?)\r?$' -and $a.out.Contains($Matches[1])) 'both sides have the same four words'
  $kept = Get-Content (Join-Path $env:LOCALAPPDATA 'NeroNet\manage.json') -Raw | ConvertFrom-Json
  $key = [Security.Cryptography.CngKey]::Open($kept.id, (New-Object Security.Cryptography.CngProvider $kept.kept))
  Write-Host "The key is in: $($kept.kept)"
  Assert ($key.ExportPolicy -eq [Security.Cryptography.CngExportPolicies]::None) 'the key cannot be copied out'
  $key.Dispose()

  Assert ((Invoke-Nero state).code -eq 0) 'it opens'
  Assert ((Invoke-Nero get services).code -eq 0) 'it reads'
  # A name that is not ASCII arrives as it is, and a list of one stays a list.
  $name = 'Caff' + [char]0xE8
  [IO.File]::WriteAllText("$work\changes.json", "[{`"do`":`"device.rename`",`"node_id`":`"n`",`"name`":`"$name`"}]", (New-Object Text.UTF8Encoding $false))
  Assert ((Invoke-Nero do "$work\changes.json").code -eq 0) 'it prepares'
  $sent = [IO.File]::ReadAllText($log)
  Assert ($sent.Contains("`"steps`":[{`"do`":`"device.rename`",`"node_id`":`"n`",`"name`":`"$name`"}]")) 'what was sent is what was written'
  Assert (-not $sent.Contains('refused')) 'no signature was refused'

  Assert ((Invoke-Nero forget).code -eq 0) 'it forgets'
  $gone = $false
  try { [Security.Cryptography.CngKey]::Open($kept.id, (New-Object Security.Cryptography.CngProvider $kept.kept)).Dispose() } catch { $gone = $true }
  Assert $gone 'the key is gone from Windows too'
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Get-ChildItem Cert:\LocalMachine\Root, Cert:\LocalMachine\My | Where-Object Thumbprint -eq $cert.Thumbprint | Remove-Item
}
Write-Host 'nero.ps1 connects, signs, reads, prepares and forgets with Windows PowerShell 5.1'
