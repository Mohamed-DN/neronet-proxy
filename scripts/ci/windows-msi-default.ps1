# The MSI built for one deployment, on a disposable Windows runner (ADR 0040, release packages addendum).
#
# Runs ELEVATED on a GitHub Actions windows runner, never on a developer's computer: it installs and removes MSIs.
# The deployment here is made up (a console at example.org and a throwaway CA made on the runner); the point is
# that a double click, an install with no property at all, comes up with the console and CA baked into the MSI,
# and that an explicit value still wins.
#
# Usage: windows-msi-default.ps1 -Bin <dir with neronet-appd.exe, neronet-appctl.exe, wintun.dll>
#                                -GenericMsi <the MSI built without deployment values> -LogDir <dir>
#
# Steps, each of which fails the script:
#   1. build the MSI for the made-up deployment (build-msi.ps1 -ControlUrl -ConsoleCa), one patch version above
#   2. install it with NO property: the service runs, its command line carries the baked console and the CA file
#      in Program Files, the registry keeps the console, the CA file is the one given; uninstall leaves nothing
#   3. install it with CONTROLURL=another console: that console, and not the baked CA (it belongs to the other one)
#   4. install it with CONTROLURL and CONTROLCA of the person's own: both win
#   5. the generic MSI installed with an explicit console, then upgraded by the deployment MSI with no property:
#      the explicit console is kept (the previous install beats the baked default), the baked CA is not applied
param(
  [Parameter(Mandatory = $true)][string]$Bin,
  [Parameter(Mandatory = $true)][string]$GenericMsi,
  [Parameter(Mandatory = $true)][string]$LogDir
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Step($m) { Write-Host "== $m" }
function Pass($m) { Write-Host "PASS: $m" }
function Fail($m) { Write-Host "FAIL: $m"; $script:failed = $true }
$script:failed = $false
New-Item -ItemType Directory -Force $LogDir | Out-Null

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dest = Join-Path $env:ProgramFiles 'NeroNet'
$baked = 'https://console.example.org'
$other = 'https://other.example.org'
$script:n = 0

function Msi([string[]]$msiArgs, [string]$what) {
  $script:n++
  $log = Join-Path $LogDir ("msi-default-{0}-{1}.log" -f $script:n, $what)
  $a = $msiArgs + @('/qn', '/l*v', "`"$log`"")
  $p = Start-Process msiexec.exe -ArgumentList $a -Wait -PassThru
  if ($p.ExitCode -ne 0) {
    Write-Host "msiexec $($msiArgs -join ' ') exited with $($p.ExitCode); the log, errors and custom actions:"
    Select-String -Path $log -Pattern 'Return value 3|error|Custom Action|neronet' | Select-Object -Last 40 | ForEach-Object { Write-Host "  $($_.Line.Trim())" }
  }
  return $p.ExitCode
}
function Pipe { return [System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app' }
function WaitPipe { for ($i = 0; $i -lt 40 -and -not (Pipe); $i++) { Start-Sleep -Milliseconds 500 }; return (Pipe) }
function CommandLine { return (Get-CimInstance Win32_Service -Filter "Name='NeroNetApp'").PathName }
function Registry { return (Get-ItemProperty 'HKLM:\SOFTWARE\NeroNet' -ErrorAction SilentlyContinue) }
function Gone([string]$when) {
  $left = @()
  if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { $left += 'service' }
  if (Test-Path $dest) { $left += "files ($dest)" }
  if (Test-Path 'HKLM:\SOFTWARE\NeroNet') { $left += 'registry key' }
  if ($left.Count -eq 0) { Pass "${when}: service, files (the CA too) and registry key are gone" } else { Fail "${when}: left behind: $($left -join ', ')" }
}
function Uninstall([string]$msi, [string]$what) {
  if ((Msi @('/x', "`"$msi`"") $what) -ne 0) { Fail "the MSI did not uninstall ($what)" }
  Remove-Item (Join-Path $env:ProgramData 'NeroNet') -Recurse -Force -ErrorAction SilentlyContinue
  Gone $what
}

$cert = $null
$ownCa = Join-Path $env:ProgramData 'neronet-test-own-ca.pem'
try {
  Step '1. build the MSI for a made-up deployment'
  $cert = New-SelfSignedCertificate -Subject 'CN=NeroNet test console CA' -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(2)
  function ToPem($c) { "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($c.RawData, 'InsertLineBreaks').Replace("`r", '') + "`n-----END CERTIFICATE-----`n" }
  $caFile = Join-Path $LogDir 'test-console-ca.pem'
  [System.IO.File]::WriteAllText($caFile, (ToPem $cert), (New-Object System.Text.UTF8Encoding($false)))
  [System.IO.File]::WriteAllText($ownCa, (ToPem $cert), (New-Object System.Text.UTF8Encoding($false)))
  $ver = (Get-Content (Join-Path $repo 'packaging\windows\version.txt') -Raw).Trim()
  $p = $ver.Split('.')
  $newer = "$($p[0]).$($p[1]).$([int]$p[2] + 1)"
  $msi = Join-Path $LogDir "NeroNet-App-$newer-deployment-x64.msi"
  & (Join-Path $repo 'scripts\windows\build-msi.ps1') -Bin $Bin -Version $newer -Out $msi -ControlUrl $baked -ConsoleCa $caFile
  if (-not (Test-Path $msi)) { throw 'the deployment MSI was not built' }
  Pass "the deployment MSI is built (version $newer, console $baked, CA $((Get-Item $caFile).Length) bytes)"
  # Values that are not what they claim to be stop the build.
  $bad = Join-Path $LogDir 'private-key.pem'
  Set-Content -Path $bad -Value "-----BEGIN PRIVATE KEY-----`nQUJD`n-----END PRIVATE KEY-----"
  $refused = $false
  try { & (Join-Path $repo 'scripts\windows\build-msi.ps1') -Bin $Bin -Version $newer -Out (Join-Path $LogDir 'bad.msi') -ControlUrl $baked -ConsoleCa $bad } catch { $refused = $true }
  if ($refused -and -not (Test-Path (Join-Path $LogDir 'bad.msi'))) { Pass 'a private key is refused as the CA and no MSI is made' } else { Fail 'a private key was accepted as the CA' }

  Step '2. install with no property at all'
  if ((Msi @('/i', "`"$msi`"") 'noprop') -ne 0) { throw 'the MSI did not install with no property' }
  $svc = Get-Service NeroNetApp -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -eq 'Running') { Pass 'a double click is enough: the service is registered and running' } else { Fail "service: $($svc.Status)" }
  if (WaitPipe) { Pass 'the named pipe is served' } else { Fail 'no pipe' }
  $cl = CommandLine
  if ($cl -match [regex]::Escape($baked)) { Pass "the service's command line carries the baked console" } else { Fail "command line: $cl" }
  if ($cl -match 'control-ca.*console-ca\.pem') { Pass 'and the CA file it pins' } else { Fail "no -control-ca in: $cl" }
  $installedCa = Join-Path $dest 'console-ca.pem'
  if ((Test-Path $installedCa) -and ((Get-FileHash $installedCa).Hash -eq (Get-FileHash $caFile).Hash)) { Pass 'console-ca.pem in Program Files is the CA the build was given' } else { Fail 'console-ca.pem is missing or differs' }
  $reg = Registry
  if ($reg -and $reg.ControlUrl -eq $baked) { Pass 'the registry keeps the console for an upgrade' } else { Fail "registry: $($reg | Out-String)" }
  Uninstall $msi 'uninstall-noprop'

  Step '3. an explicit CONTROLURL overrides the baked one, and the baked CA does not follow it'
  if ((Msi @('/i', "`"$msi`"", "CONTROLURL=$other") 'explicit-url') -ne 0) { throw 'the MSI did not install with CONTROLURL' }
  $cl = CommandLine
  if ($cl -match [regex]::Escape($other) -and $cl -notmatch [regex]::Escape($baked)) { Pass "the service uses $other, not the baked console" } else { Fail "command line: $cl" }
  if ($cl -notmatch 'control-ca') { Pass 'the CA of the deployment is not pinned for another console' } else { Fail "-control-ca in: $cl" }
  $svc = Get-Service NeroNetApp -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -eq 'Running') { Pass 'the service runs' } else { Fail "service: $($svc.Status)" }
  Uninstall $msi 'uninstall-explicit-url'

  Step '4. an explicit CONTROLURL and CONTROLCA win together'
  if ((Msi @('/i', "`"$msi`"", "CONTROLURL=$other", "CONTROLCA=`"$ownCa`"") 'explicit-ca') -ne 0) { throw 'the MSI did not install with CONTROLCA' }
  $cl = CommandLine
  if ($cl -match [regex]::Escape($other) -and $cl -match 'neronet-test-own-ca\.pem' -and $cl -notmatch 'console-ca\.pem') { Pass 'the person''s own CA file is pinned, not the baked one' } else { Fail "command line: $cl" }
  $svc = Get-Service NeroNetApp -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -eq 'Running') { Pass 'the service runs with it' } else { Fail "service: $($svc.Status)" }
  Uninstall $msi 'uninstall-explicit-ca'

  Step '5. an upgrade keeps the console the person gave, whatever the new MSI bakes in'
  if ((Msi @('/i', "`"$GenericMsi`"", "CONTROLURL=$other") 'generic') -ne 0) { throw 'the generic MSI did not install' }
  if ((Msi @('/i', "`"$msi`"") 'upgrade') -ne 0) { throw 'the deployment MSI did not upgrade the generic one' }
  $cl = CommandLine
  $reg = Registry
  if ($cl -match [regex]::Escape($other) -and $cl -notmatch [regex]::Escape($baked) -and $reg.ControlUrl -eq $other) { Pass "after the upgrade the service still talks to $other" } else { Fail "command line: $cl; registry: $($reg | Out-String)" }
  if ($reg.Version -eq $newer) { Pass "the upgrade did happen (version $newer)" } else { Fail "version after the upgrade: $($reg.Version)" }
  Uninstall $msi 'uninstall-upgraded'
} catch {
  Write-Host "ERROR: $_"
  $script:failed = $true
} finally {
  Step 'cleanup'
  if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) {
    $d = Join-Path $dest 'neronet-appd.exe'
    if (Test-Path $d) { & $d uninstall -purge-state } else { sc.exe delete NeroNetApp | Out-Null }
  }
  Remove-Item $ownCa -Force -ErrorAction SilentlyContinue
  if ($cert) { Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue }
}
if ($script:failed) { exit 1 }
exit 0
