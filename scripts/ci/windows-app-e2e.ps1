# The Windows app signed in against a real console, with a real peer (ADR 0040, Windows addendum).
#
# Runs ELEVATED on a GitHub Actions windows runner, never on a developer's computer: it starts a PostgreSQL
# cluster, the console's Node backend (no Valkey: the backend falls back to its in-memory bus, checked below),
# one mesh node as the peer, installs the app's service, signs it in by code, brings the Wintun tunnel up,
# reaches the peer by address and by name, and removes all of it again.
#
# Usage: windows-app-e2e.ps1 -Bin <dir with neronet-appd.exe, neronet-appctl.exe, sovereign-node.exe, wintun.dll>
#
# Steps, each of which fails the script:
#   1. PostgreSQL and the backend come up; a person with an authenticator exists
#   2. the service starts signed out; a sign-in by code is approved through the console API
#   3. the tunnel comes up on a real Wintun adapter; the peer is reached by overlay address, TCP echo
#   4. the peer is resolved by name through the NRPT rule and reached by name; an unknown name is not
#   5. disconnect and uninstall leave no adapter, no NRPT rule, no pipe and no service
param(
  [Parameter(Mandatory = $true)][string]$Bin,
  [string]$Repo = (Get-Location).Path
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Step($m) { Write-Host "== $m" }
function Pass($m) { Write-Host "PASS: $m" }
function Fail($m) { Write-Host "FAIL: $m"; $script:failed = $true }
$script:failed = $false

function RandomHex([int]$bytes) {
  $b = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $h = -join ($b | ForEach-Object { $_.ToString('x2') })
  Write-Host "::add-mask::$h"
  return $h
}

$work = Join-Path $env:RUNNER_TEMP 'neronet-e2e'
New-Item -ItemType Directory -Force $work | Out-Null
$dest = Join-Path $env:ProgramFiles 'NeroNet'
$state = Join-Path $env:ProgramData 'NeroNet\app'
$pgPort = 55432
$apiPort = 8081
$console = "http://127.0.0.1:$apiPort"
$echoPort = 9999
$pgPass = RandomHex 16
$adminPass = RandomHex 16
$regToken = RandomHex 24
$procs = @()
$serviceInstalled = $false

function PgBin {
  foreach ($c in @($env:PGBIN, $(if ($env:PGROOT) { Join-Path $env:PGROOT 'bin' }))) {
    if ($c -and (Test-Path (Join-Path $c 'initdb.exe'))) { return $c }
  }
  $f = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\initdb.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) { return $f.DirectoryName }
  throw 'no PostgreSQL on this runner'
}

function Ctl {
  $o = & (Join-Path $dest 'neronet-appctl.exe') @args 2>&1 | Out-String
  return $o
}
function P($o, [string]$n) { if ($o -and $o.PSObject.Properties[$n]) { return $o.PSObject.Properties[$n].Value } return $null }
function CtlState {
  $o = & (Join-Path $dest 'neronet-appctl.exe') state 2>&1 | Out-String
  try { return ($o | ConvertFrom-Json).state } catch { return $null }
}
function WaitPhase([string]$want, [int]$seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    $s = CtlState
    if ($s -and $s.phase -eq $want) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}
function Driver {
  $env:CONSOLE = $console
  $env:ADMIN_PASS = $adminPass
  $env:WORK = $work
  $o = & node (Join-Path $Repo 'scripts\dev\scenarios\app-e2e.mjs') @args 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "console driver '$($args -join ' ')' failed: $o" }
  return $o
}
function PeerEcho([string]$target, [string]$text) {
  $o = & (Join-Path $dest 'neronet-appctl.exe') echo direct $target $text 2>&1 | Out-String
  return @{ Ok = ($LASTEXITCODE -eq 0 -and $o.Trim() -eq $text); Out = $o.Trim() }
}
function TailLog([string]$path, [int]$n = 40) {
  if (Test-Path $path) { Write-Host "---- $path"; Get-Content $path -Tail $n }
}

try {
  Step 'PostgreSQL and the backend'
  $pgbin = PgBin
  $pgdata = Join-Path $work 'pgdata'
  Set-Content -Path (Join-Path $work 'pwfile') -Value $pgPass -NoNewline
  & (Join-Path $pgbin 'initdb.exe') -D $pgdata -U neronet --pwfile (Join-Path $work 'pwfile') --auth=scram-sha-256 -E UTF8 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'initdb failed' }
  & (Join-Path $pgbin 'pg_ctl.exe') -D $pgdata -o "-p $pgPort -c listen_addresses=127.0.0.1" -l (Join-Path $work 'postgres.log') -w start | Out-Null
  if ($LASTEXITCODE -ne 0) { TailLog (Join-Path $work 'postgres.log'); throw 'PostgreSQL did not start' }
  $env:PGPASSWORD = $pgPass
  & (Join-Path $pgbin 'createdb.exe') -h 127.0.0.1 -p $pgPort -U neronet neronet_db
  if ($LASTEXITCODE -ne 0) { throw 'createdb failed' }
  Pass "PostgreSQL $(& (Join-Path $pgbin 'postgres.exe') --version) on 127.0.0.1:$pgPort"

  Push-Location (Join-Path $Repo 'console\backend')
  npm ci --no-audit --no-fund 2>&1 | Select-Object -Last 3
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  Pop-Location

  $env:NODE_ENV = 'production'
  $env:HOST = '127.0.0.1'
  $env:PORT = "$apiPort"
  $env:DATABASE_URL = "postgresql://neronet:$pgPass@127.0.0.1:$pgPort/neronet_db"
  $env:POSTGRES_HOST = '127.0.0.1'; $env:POSTGRES_PORT = "$pgPort"; $env:POSTGRES_USER = 'neronet'
  $env:POSTGRES_PASSWORD = $pgPass; $env:POSTGRES_DB = 'neronet_db'
  # No Valkey on this runner and none is configured: the address below has nobody listening.
  $env:VALKEY_URL = 'redis://127.0.0.1:6399'; $env:VALKEY_HOST = '127.0.0.1'; $env:VALKEY_PORT = '6399'
  $env:SOVEREIGN_JWT_SECRET = RandomHex 32
  $env:SOVEREIGN_REFRESH_SECRET = RandomHex 32
  $env:SOVEREIGN_AUDIT_HMAC_SECRET = RandomHex 32
  $env:SOVEREIGN_SHRED_KEK_SECRET = RandomHex 32
  $env:SOVEREIGN_ADMIN_PASS = $adminPass
  $env:SOVEREIGN_REGISTRATION_TOKEN = $regToken
  $env:SOVEREIGN_MFA_MANDATORY = 'off'
  $env:SOVEREIGN_DATA_DIR = Join-Path $work 'backend-data'
  New-Item -ItemType Directory -Force $env:SOVEREIGN_DATA_DIR | Out-Null
  $env:SOVEREIGN_CONTRACT_SCHEMA_DIR = Join-Path $Repo 'api\contract\v4'
  $env:CORS_ORIGIN = $console
  $backendOut = Join-Path $work 'backend.out'; $backendErr = Join-Path $work 'backend.err'
  $procs += Start-Process -FilePath node -ArgumentList 'server.js' -WorkingDirectory (Join-Path $Repo 'console\backend') `
    -RedirectStandardOutput $backendOut -RedirectStandardError $backendErr -PassThru -WindowStyle Hidden
  $up = $false
  for ($i = 0; $i -lt 90; $i++) {
    try { if ((Invoke-WebRequest -Uri "$console/api/health" -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { $up = $true; break } } catch { }
    Start-Sleep -Seconds 1
  }
  if (-not $up) { TailLog $backendOut 60; TailLog $backendErr 60; throw 'the backend did not become healthy' }
  Pass 'the console backend answers /api/health'
  # The in-memory fallback is a claim to check, not to assume.
  $bl = (Get-Content $backendOut, $backendErr -ErrorAction SilentlyContinue) -join "`n"
  if ($bl -match 'in-memory state bus') { Pass 'no Valkey: the backend says it runs on its in-memory state bus' } else { Fail 'the backend did not say it fell back to the in-memory bus' }

  Step 'a mesh node as the peer'
  $env:SOVEREIGN_REGISTRATION_TOKEN = $regToken
  $peerOut = Join-Path $work 'peer.out'; $peerErr = Join-Path $work 'peer.err'
  $procs += Start-Process -FilePath (Join-Path $Bin 'sovereign-node.exe') -WorkingDirectory $work -PassThru -WindowStyle Hidden `
    -ArgumentList '-control-url', $console, '-dataplane', 'netstack', '-overlay-echo-port', "$echoPort", '-identity', (Join-Path $work 'peer.key'), '-socks-addr', '127.0.0.1:1081', '-http-addr', '127.0.0.1:8088' `
    -RedirectStandardOutput $peerOut -RedirectStandardError $peerErr
  Remove-Item Env:\SOVEREIGN_REGISTRATION_TOKEN
  Pass 'sovereign-node started (netstack, overlay echo on 9999)'

  Step 'install the service'
  New-Item -ItemType Directory -Force $dest | Out-Null
  foreach ($f in 'neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') { Copy-Item (Join-Path $Bin $f) $dest -Force }
  $appd = Join-Path $dest 'neronet-appd.exe'
  & $appd install -control-url $console -name ci-runner
  if ($LASTEXITCODE -ne 0) { throw 'install failed' }
  $serviceInstalled = $true
  & $appd start
  if ($LASTEXITCODE -ne 0) { throw 'start failed' }
  $s = $null
  for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
  if ($s -and $s.phase -eq 'signed_out') { Pass 'the service answers on the pipe, signed out' } else { throw 'the service did not answer signed_out' }

  Step 'a person with an authenticator, and a sign-in by code approved through the console API'
  $o = Driver 'prepare'
  Pass "a person turned on an authenticator ($(($o | ConvertFrom-Json).person))"
  $o = Ctl 'signin'
  if ($o -notmatch '"user_code":"([^"]+)"') { throw "no user code in the sign-in answer: $o" }
  $code = $Matches[1]
  $o = Driver 'approve' $code
  Write-Host $o
  if (WaitPhase 'disconnected' 90) {
    $s = CtlState
    $nodeId = (P $s 'node_id')
    Pass "signed in and joined as $nodeId for $(P $s 'account')"
  } else { Fail "sign-in did not end with the app joined: $(Ctl 'state')"; throw 'cannot go on without a signed-in app' }

  Step 'wait for the peer to be in the console'
  $peerAddr = $null; $peerName = $null
  for ($i = 0; $i -lt 90 -and -not $peerAddr; $i++) {
    $o = Driver 'peers' $nodeId
    $line = ($o -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    if ($line) { $f = $line.Trim() -split ' '; $peerAddr = $f[1]; $peerName = $f[2] } else { Start-Sleep -Seconds 1 }
  }
  if (-not $peerAddr) { TailLog $peerOut; TailLog $peerErr; throw 'the peer never registered' }
  Pass "the peer is $peerName at $peerAddr"

  Step 'connect and reach the peer by its overlay address'
  $o = Ctl 'connect'
  if (-not (WaitPhase 'connected' 60)) { Fail "connect failed: $(Ctl 'state')"; throw 'cannot go on without a tunnel' }
  $s = CtlState
  Pass "the tunnel is up (method $(P $s 'method'), transport $(P $s 'transport'))"
  $ad = Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue
  if ($ad -and $ad.Status -eq 'Up') { Pass "adapter nero0 is up: $((Get-NetIPAddress -InterfaceAlias nero0 -AddressFamily IPv4 | ForEach-Object { "$($_.IPAddress)/$($_.PrefixLength)" }) -join ',')" } else { Fail 'adapter nero0 is not up' }
  $r = $null
  for ($i = 0; $i -lt 60; $i += 3) {
    $r = PeerEcho "${peerAddr}:$echoPort" 'hello-first'
    if ($r.Ok) { break }
    Start-Sleep -Seconds 3
  }
  $r = PeerEcho "${peerAddr}:$echoPort" 'hello-one'
  if ($r.Ok) { Pass "real TCP to ${peerAddr}:$echoPort through the app's tunnel: $($r.Out)" } else { Fail "the peer is not reachable: $($r.Out)" }

  Step 'the peer by name, through the NRPT rule'
  $s = CtlState
  $nm = P $s 'names'
  if ($nm -and $nm.status -eq 'ok' -and $nm.method -eq 'nrpt') { Pass 'the app reports mesh names as set up (nrpt)' } else { Fail "names state: $($nm | ConvertTo-Json -Compress)" }
  $label = $peerName.ToLower()
  $addrs = $null
  for ($i = 0; $i -lt 20 -and -not $addrs; $i++) {
    try { $addrs = [System.Net.Dns]::GetHostAddresses("$label.mesh") | ForEach-Object { $_.IPAddressToString } } catch { Start-Sleep -Milliseconds 500 }
  }
  if ($addrs -and ($addrs -contains $peerAddr)) { Pass "$label.mesh resolves to $peerAddr with the system's own resolver" } else { Fail "$label.mesh did not resolve to ${peerAddr}: $addrs" }
  $r = PeerEcho "$label.mesh:$echoPort" 'by-name'
  if ($r.Ok) { Pass "real TCP to $label.mesh, by name: $($r.Out)" } else { Fail "by name: $($r.Out)" }
  $ghost = $null
  try { $ghost = [System.Net.Dns]::GetHostAddresses('ghost.mesh') } catch { }
  if (-not $ghost) { Pass 'an unknown mesh name does not resolve' } else { Fail "an unknown mesh name resolved: $ghost" }
  $rules = Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }
  if ($rules) { Pass "NRPT rule of ours: $(($rules.Namespace) -join ',') -> $(($rules.NameServers) -join ',')" } else { Fail 'no NRPT rule of ours while connected' }

  Step 'disconnect, stop and uninstall leave nothing behind'
  $o = Ctl 'disconnect'
  if (WaitPhase 'disconnected' 30) { Pass 'disconnected' } else { Fail "disconnect: $(Ctl 'state')" }
  Start-Sleep -Seconds 2
  if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { Fail 'the adapter nero0 is left after disconnect' } else { Pass 'no adapter after disconnect' }
  if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }) { Fail 'an NRPT rule of ours is left after disconnect' } else { Pass 'no NRPT rule after disconnect' }
} catch {
  Write-Host "ERROR: $_"
  $script:failed = $true
} finally {
  Step 'cleanup'
  if ($serviceInstalled) {
    $appd = Join-Path $dest 'neronet-appd.exe'
    & $appd stop
    if ([System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app') { Fail 'the pipe is still there after stop' } else { Pass 'pipe gone after stop' }
    if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }) { Fail 'an NRPT rule of ours is left' } else { Pass 'no NRPT rule of ours left' }
    if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { Fail 'the adapter nero0 is left' } else { Pass 'no adapter left' }
    & $appd uninstall
    if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { Fail 'the service is still registered' } else { Pass 'service removed' }
    Write-Host '== service.log'
    Get-Content (Join-Path $state 'service.log') -ErrorAction SilentlyContinue
  }
  foreach ($p in $procs) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
  try { & (Join-Path (PgBin) 'pg_ctl.exe') -D (Join-Path $work 'pgdata') -m immediate stop | Out-Null } catch { }
  if ($script:failed) {
    TailLog (Join-Path $work 'backend.out') 60
    TailLog (Join-Path $work 'backend.err') 60
    TailLog (Join-Path $work 'peer.out') 60
    TailLog (Join-Path $work 'peer.err') 60
  }
}
if ($script:failed) { exit 1 }
