# The MSI on a disposable Windows runner, without a console (ADR 0040, Windows addendum, third slice).
#
# Runs ELEVATED on a GitHub Actions windows runner, never on a developer's computer: it installs and removes an
# MSI, so it registers a service, a PATH entry and registry values. The sign-in, tunnel and upgrade checks are in
# windows-app-e2e.ps1 (-Msi); this script covers what needs no console.
#
# Usage: windows-msi-smoke.ps1 -Msi <NeroNet.msi> -Bin <dir with neronet-appd.exe, neronet-appctl.exe, wintun.dll> -LogDir <dir>
#
# Steps, each of which fails the script:
#   1. the service that `neronet-appd install` makes, by hand from another Program Files directory, is recorded
#   2. install the MSI (/qn, with a log): files, service running, pipe, PATH, registry, owner, state directory ACL
#   3. the service the MSI made is identical to the one `install` made (configuration and security descriptor)
#   4. uninstall: no service, no files, no pipe, no state directory, no PATH entry, no registry value
#   5. install again, uninstall with KEEPSTATE=1: the state directory stays and is the only thing left
#   6. an installation that fails (a service of that name is in the way) is rolled back: no files are left
param(
  [Parameter(Mandatory = $true)][string]$Msi,
  [Parameter(Mandatory = $true)][string]$Bin,
  [Parameter(Mandatory = $true)][string]$LogDir
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Step($m) { Write-Host "== $m" }
function Pass($m) { Write-Host "PASS: $m" }
function Fail($m) { Write-Host "FAIL: $m"; $script:failed = $true }
$script:failed = $false
New-Item -ItemType Directory -Force $LogDir | Out-Null

$dest = Join-Path $env:ProgramFiles 'NeroNet'
$direct = Join-Path $env:ProgramFiles 'NeroNetDirect'
$state = Join-Path $env:ProgramData 'NeroNet\app'
$url = 'http://127.0.0.1:9'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$script:n = 0

function Msi([string[]]$msiArgs, [string]$what) {
  $script:n++
  $log = Join-Path $LogDir ("msi-{0}-{1}.log" -f $script:n, $what)
  $a = $msiArgs + @('/qn', '/l*v', "`"$log`"")
  $p = Start-Process msiexec.exe -ArgumentList $a -Wait -PassThru
  if ($p.ExitCode -ne 0) {
    Write-Host "msiexec $($msiArgs -join ' ') exited with $($p.ExitCode); the log, errors and custom actions:"
    Select-String -Path $log -Pattern 'Return value 3|error|Custom Action|neronet' | Select-Object -Last 40 | ForEach-Object { Write-Host "  $($_.Line.Trim())" }
  }
  return $p.ExitCode
}
function Pipe { return [System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app' }
function MachinePath { return [Environment]::GetEnvironmentVariable('Path', 'Machine') }
function Config {
  $s = Get-CimInstance Win32_Service -Filter "Name='NeroNetApp'"
  if (-not $s) { return $null }
  return [ordered]@{
    DisplayName = $s.DisplayName; Description = $s.Description; StartMode = $s.StartMode; StartName = $s.StartName
    ErrorControl = $s.ErrorControl; ServiceType = $s.ServiceType; DesktopInteract = $s.DesktopInteract
    PathName = $s.PathName
    Failure = ((sc.exe qfailure NeroNetApp | Out-String) -replace '\s+', ' ').Trim()
    Sd = (sc.exe sdshow NeroNetApp | Out-String).Trim()
  }
}
function NothingLeft([string]$when) {
  $left = @()
  if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { $left += 'service' }
  if (Test-Path $dest) { $left += "files ($dest)" }
  if (Pipe) { $left += 'pipe' }
  if (Test-Path (Join-Path $env:ProgramData 'NeroNet')) { $left += 'state directory' }
  if ((MachinePath) -split ';' | Where-Object { $_.TrimEnd('\') -eq $dest }) { $left += 'PATH entry' }
  if (Test-Path 'HKLM:\SOFTWARE\NeroNet') { $left += 'registry key' }
  if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }) { $left += 'NRPT rule' }
  if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { $left += 'adapter' }
  $f = Join-Path $LogDir 'wfp-left.xml'; netsh wfp show filters file=$f 2>&1 | Out-Null
  if ((Test-Path $f) -and ([regex]::Matches([System.IO.File]::ReadAllText($f), 'NeroNet kill switch: ')).Count -gt 0) { $left += 'WFP filters' }
  $uninst = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'NeroNet' }
  if ($uninst) { $left += 'Add/Remove Programs entry' }
  if ($left.Count -eq 0) { Pass "${when}: nothing is left (service, files, pipe, state directory, PATH entry, registry key, NRPT rule, adapter, WFP filters, Programs entry)" }
  else { Fail "${when}: left behind: $($left -join ', ')" }
}

try {
  Step '1. what neronet-appd install makes, by hand'
  New-Item -ItemType Directory -Force $direct | Out-Null
  foreach ($f in 'neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') { Copy-Item (Join-Path $Bin $f) $direct -Force }
  & (Join-Path $direct 'neronet-appd.exe') install -control-url $url -name smoke
  if ($LASTEXITCODE -ne 0) { throw 'neronet-appd install failed' }
  $byHand = Config
  & (Join-Path $direct 'neronet-appd.exe') uninstall
  Remove-Item $direct -Recurse -Force
  if ($byHand) { Pass "recorded the service of install ($($byHand.StartMode), $($byHand.StartName), owner in its command line)" } else { throw 'no service after install' }

  Step '2. install the MSI'
  if ((Msi @('/i', "`"$Msi`"", "CONTROLURL=$url", 'DEVICENAME=smoke') 'install') -ne 0) { throw 'the MSI did not install' }
  $missing = @('neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') | Where-Object { -not (Test-Path (Join-Path $dest $_)) }
  if (-not $missing) { Pass "neronet-appd.exe, neronet-appctl.exe and wintun.dll are in $dest" } else { Fail "missing: $missing" }
  $svc = Get-Service NeroNetApp -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -eq 'Running') { Pass 'the service is registered and running' } else { Fail "service: $($svc.Status)" }
  for ($i = 0; $i -lt 30 -and -not (Pipe); $i++) { Start-Sleep -Milliseconds 500 }
  if (Pipe) { Pass 'the named pipe is served' } else { Fail 'no pipe' }
  $o = & (Join-Path $dest 'neronet-appctl.exe') state 2>&1 | Out-String
  if ($o -match 'signed_out') { Pass 'neronet-appctl, run by the installing user, reads the state: signed out' } else { Fail "appctl state: $o" }
  # PATH: the machine value has it, and a program started now (which reads the machine value) finds the command.
  if ((MachinePath) -split ';' | Where-Object { $_.TrimEnd('\') -eq $dest }) { Pass "the machine PATH has $dest" } else { Fail 'PATH entry missing' }
  $env:PATH = (MachinePath) + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  if ((Get-Command neronet-appctl.exe -ErrorAction SilentlyContinue).Source -eq (Join-Path $dest 'neronet-appctl.exe')) { Pass 'neronet-appctl is found on the PATH' } else { Fail 'neronet-appctl is not found on the PATH' }
  $reg = Get-ItemProperty 'HKLM:\SOFTWARE\NeroNet' -ErrorAction SilentlyContinue
  if ($reg -and $reg.ControlUrl -eq $url -and $reg.OwnerSid -eq $me -and $reg.DeviceName -eq 'smoke') { Pass "the registry keeps the console address, the owner and the name for an upgrade (owner $me)" } else { Fail "registry: $($reg | Out-String)" }
  $viaMsi = Config
  if ($viaMsi.PathName -match [regex]::Escape("-owner-sid $me")) { Pass 'the service is registered for the installing user (its command line carries their SID)' } else { Fail "command line: $($viaMsi.PathName)" }
  $sddl = (Get-Acl $state).Sddl
  if ($sddl -match 'D:PAI\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)$') { Pass "the state directory is closed to SYSTEM and Administrators: $sddl" } else { Fail "state directory ACL: $sddl" }

  Step '3. the service of the MSI is the service of install'
  $diff = @()
  foreach ($k in $byHand.Keys) {
    $a = "$($byHand[$k])" -replace 'NeroNetDirect', 'NeroNet'
    $b = "$($viaMsi[$k])"
    if ($k -eq 'PathName') { $a = $a -replace '\s+', ' '; $b = $b -replace '\s+', ' ' }
    if ($a -ne $b) { $diff += "$k`n    by hand: $a`n    by MSI:  $b" }
  }
  if (-not $diff) { Pass "same display name, description, start mode, account, error control, type, failure actions, security descriptor and command line ($($byHand.Keys.Count) fields compared)" }
  else { Fail "the service differs from the one install makes:`n$($diff -join "`n")" }

  Step '4. uninstall'
  if ((Msi @('/x', "`"$Msi`"") 'uninstall') -ne 0) { Fail 'the MSI did not uninstall' }
  NothingLeft 'uninstall'

  Step '5. KEEPSTATE=1 keeps the state directory and nothing else'
  if ((Msi @('/i', "`"$Msi`"", "CONTROLURL=$url") 'reinstall') -ne 0) { throw 'the MSI did not install again' }
  for ($i = 0; $i -lt 30 -and -not (Test-Path $state); $i++) { Start-Sleep -Milliseconds 500 }
  Set-Content -Path (Join-Path $state 'marker.txt') -Value 'kept'
  if ((Msi @('/x', "`"$Msi`"", 'KEEPSTATE=1') 'uninstall-keepstate') -ne 0) { Fail 'the MSI did not uninstall with KEEPSTATE=1' }
  if (Test-Path (Join-Path $state 'marker.txt')) { Pass 'KEEPSTATE=1: the state directory and its content are still there' } else { Fail 'KEEPSTATE=1: the state directory was deleted' }
  if (-not (Get-Service NeroNetApp -ErrorAction SilentlyContinue) -and -not (Test-Path $dest) -and -not (Pipe) -and -not (Test-Path 'HKLM:\SOFTWARE\NeroNet')) { Pass 'KEEPSTATE=1: service, files, pipe and registry are gone' } else { Fail 'KEEPSTATE=1: more than the state is left' }
  Remove-Item (Join-Path $env:ProgramData 'NeroNet') -Recurse -Force -ErrorAction SilentlyContinue

  Step '6. a failed installation is rolled back'
  sc.exe create NeroNetApp binPath= "$env:SystemRoot\System32\cmd.exe" | Out-Null
  $code = Msi @('/i', "`"$Msi`"", "CONTROLURL=$url") 'failing'
  if ($code -ne 0) { Pass "the installation fails when install cannot register the service (msiexec exit $code)" } else { Fail 'the installation succeeded although the service name was taken' }
  if (-not (Test-Path $dest)) { Pass 'rolled back: no file is left in Program Files' } else { Fail "rolled back: $dest is still there" }
  sc.exe delete NeroNetApp 2>&1 | Out-Null
  Remove-Item (Join-Path $env:ProgramData 'NeroNet') -Recurse -Force -ErrorAction SilentlyContinue
} catch {
  Write-Host "ERROR: $_"
  $script:failed = $true
} finally {
  Step 'cleanup'
  if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) {
    $d = Join-Path $dest 'neronet-appd.exe'
    if (Test-Path $d) { & $d uninstall -purge-state } else { sc.exe delete NeroNetApp | Out-Null }
  }
  Get-ChildItem $LogDir -Filter 'msi-*.log' | ForEach-Object { Write-Host "log kept: $($_.Name) ($($_.Length) bytes)" }
}
if ($script:failed) { exit 1 }
exit 0
