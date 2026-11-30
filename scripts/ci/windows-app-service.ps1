# The Windows app service on a disposable Windows runner (ADR 0040, Windows addendum).
#
# Runs ELEVATED on a GitHub Actions windows runner, never on a developer's computer: it installs a
# service, puts a Wintun driver adapter up, adds a local user and removes all of it at the end.
#
# Usage: windows-app-service.ps1 -Bin <dir with neronet-appd.exe, neronet-appctl.exe, wintun.dll>
#
# Steps, each of which fails the script:
#   1. install the service from Program Files (the installer refuses any other place) and start it
#   2. the owner talks to it over the named pipe: status says signed out and the kill switch off
#   3. the kill switch refuses a mode it does not know
#   4. a second local user is refused at the pipe (red first: the owner is admitted by the same command)
#   5. a sign-in that cannot reach a console fails with a reason and leaves the service running
#   6. stop and uninstall: the pipe, the adapter and the NRPT rule are gone
param([Parameter(Mandatory = $true)][string]$Bin)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Step($m) { Write-Host "== $m" }
function Pass($m) { Write-Host "PASS: $m" }
function Fail($m) { Write-Host "FAIL: $m"; $script:failed = $true }
$script:failed = $false

$dest = Join-Path $env:ProgramFiles 'NeroNet'
New-Item -ItemType Directory -Force $dest | Out-Null
foreach ($f in 'neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') {
  Copy-Item (Join-Path $Bin $f) $dest -Force
}
$appd = Join-Path $dest 'neronet-appd.exe'
$ctl = Join-Path $dest 'neronet-appctl.exe'
$state = Join-Path $env:ProgramData 'NeroNet\app'

Step 'a program outside Program Files is refused'
$outside = Join-Path $env:RUNNER_TEMP 'outside'
New-Item -ItemType Directory -Force $outside | Out-Null
Copy-Item $appd, (Join-Path $dest 'wintun.dll') $outside -Force
$p = Start-Process -FilePath (Join-Path $outside 'neronet-appd.exe') -ArgumentList 'install', '-control-url', 'http://127.0.0.1:9' -Wait -PassThru -NoNewWindow
if ($p.ExitCode -ne 0 -and -not (Get-Service NeroNetApp -ErrorAction SilentlyContinue)) { Pass 'install from a writable directory refused, nothing installed' } else { Fail 'install from outside Program Files was not refused' }

Step 'install and start the service'
# The console address is a loopback port nobody listens on: this job proves the service, the pipe and the
# tunnel's moving parts, not a sign-in (see the ADR addendum for where the job stops).
& $appd install -control-url http://127.0.0.1:9 -name ci-runner
if ($LASTEXITCODE -ne 0) { throw 'install failed' }
& $appd start
if ($LASTEXITCODE -ne 0) { Get-Content (Join-Path $state 'service.log') -ErrorAction SilentlyContinue; throw 'start failed' }
Pass 'service installed and running'

Step 'the owner reaches the service over the pipe'
$status = ''
for ($i = 0; $i -lt 20; $i++) {
  $status = (& $ctl status 2>&1 | Out-String)
  if ($LASTEXITCODE -eq 0) { break }
  Start-Sleep -Milliseconds 500
}
Write-Host $status
if ($status -match 'phase:\s+signed_out') { Pass 'status over the named pipe: signed out' } else { Fail 'status did not answer signed_out' }
if ($status -match 'killswitch: off') { Pass 'status says the kill switch is off (there is one, not armed)' } else { Fail 'status does not say the kill switch is off' }

Step 'the kill switch refuses a mode it does not know'
$out = (& $ctl killswitch sometimes 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -and $out -match 'auto, on, lockdown or off') { Pass 'an unknown kill switch mode is refused with the list of modes' } else { Fail "an unknown mode was not refused honestly: $out" }
# The modes themselves, with a tunnel and a probe, are exercised by windows-app-e2e.ps1.

Step 'the state directory and the pipe are not open to other users'
$acl = (Get-Acl $state).Access | ForEach-Object { $_.IdentityReference.Value }
if (($acl | Where-Object { $_ -match 'Users|Everyone|Authenticated' })) { Fail "state directory admits: $acl" } else { Pass "state directory admits only: $($acl -join ', ')" }

Step 'a second local user is refused'
$work = 'C:\neronet-ci'
New-Item -ItemType Directory -Force $work | Out-Null
icacls $work /grant 'Users:(OI)(CI)M' | Out-Null
$pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ }) + 'aA1!'
Write-Host "::add-mask::$pw"
New-LocalUser -Name neronetb -Password (ConvertTo-SecureString $pw -AsPlainText -Force) -AccountNeverExpires -PasswordNeverExpires | Out-Null
try {
  $cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\neronetb", (ConvertTo-SecureString $pw -AsPlainText -Force))
  $o = Join-Path $work 'second.out'; $e = Join-Path $work 'second.err'
  $p = Start-Process -FilePath $ctl -ArgumentList 'status' -Credential $cred -WorkingDirectory $work -RedirectStandardOutput $o -RedirectStandardError $e -Wait -PassThru
  $txt = (Get-Content $o, $e -Raw -ErrorAction SilentlyContinue) -join ' '
  Write-Host "second user: exit $($p.ExitCode): $txt"
  if ($p.ExitCode -ne 0 -and $txt -match 'Access is denied' -and $txt -notmatch 'signed_out') { Pass 'a second local user cannot use the pipe' } else { Fail 'the second local user was not refused' }
  # The same command, by the owner, was admitted above: the refusal is the pipe's, not a broken command.
} finally {
  Remove-LocalUser -Name neronetb
}

Step 'a sign-in with no console fails with a reason'
$out = (& $ctl signin 2>&1 | Out-String)
Write-Host $out
if ($LASTEXITCODE -ne 0 -and $out.Trim().Length -gt 0) { Pass 'signin without a reachable console is an error with a message' } else { Fail 'signin did not fail visibly' }
$status = (& $ctl status 2>&1 | Out-String)
if ($LASTEXITCODE -eq 0) { Pass 'the service is still answering after the failed sign-in' } else { Fail 'the service stopped answering' }

Step 'stop and uninstall leave nothing behind'
& $appd stop
if ($LASTEXITCODE -ne 0) { Fail 'stop failed' }
if ([System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app') { Fail 'the pipe is still there after stop' } else { Pass 'pipe gone after stop' }
$nrpt = Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }
if ($nrpt) { Fail 'an NRPT rule of ours is left' } else { Pass 'no NRPT rule of ours left' }
if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { Fail 'the adapter nero0 is left' } else { Pass 'no adapter left' }
& $appd uninstall
if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { Fail 'the service is still registered' } else { Pass 'service removed' }

Write-Host '== service.log'
Get-Content (Join-Path $state 'service.log') -ErrorAction SilentlyContinue
# The next steps of the job install the MSI into the same place and look for what is left: leave a clean machine.
Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item (Split-Path -Parent $state) -Recurse -Force -ErrorAction SilentlyContinue
if ($script:failed) { exit 1 }
