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
#   4b. the direct exit: two more peers as exits, the exit chosen in the app: routes, DNS through the exit, the kill
#      switch armed by mode auto, LAN refused and let through, nothing of an ordinary process on the card through two
#      switches and the death of an exit, clearing restores routes, DNS and the kill switch
#   5. the kill switch is switched 300 times between lockdown and off with GOGC=1 and the runtime's pointer
#      checks on; the service stays up and the probe is refused in lockdown and passes with the switch off
#   6. disconnect and uninstall leave no adapter, no NRPT rule, no pipe and no service
#
# With -Msi the service is installed by that MSI (msiexec /qn, with a log) instead of by copying the files, and the
# script drives the installed copy. With -MsiUpgrade as well, after the kill switch checks a second, newer MSI is
# installed over the first one and the script checks that the sign-in, the kill switch mode and the filters survive
# and that the tunnel comes back by itself; then the MSI is uninstalled with KEEPSTATE=1 and installed again (the
# sign-in must still be there), and uninstalled for good, and the machine must hold nothing of the app.
param(
  [Parameter(Mandatory = $true)][string]$Bin,
  [string]$Repo = (Get-Location).Path,
  # Extra service restarts under lockdown after the normal flow, each checked the same way (0 in normal runs).
  # A manual dispatch sets it to measure how often the peer stays unreachable after a restart.
  [int]$RestartLoops = 0,
  [string]$Msi = '',
  [string]$MsiUpgrade = '',
  [string]$MsiLogDir = ''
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
if (-not $MsiLogDir) { $MsiLogDir = Join-Path $work 'msi' }
New-Item -ItemType Directory -Force $MsiLogDir | Out-Null
$script:msiN = 0
$installedMsi = ''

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
# The kill switch probe: an ordinary process (this one, never the service) sends to an address outside the
# machine. 203.0.113.80 is TEST-NET-3, nobody answers there; what matters is whether a packet leaves.
$leakIp = '203.0.113.80'
function Probe {
  $r = @{ Udp = 'sent'; Tcp = '' }
  $u = New-Object System.Net.Sockets.UdpClient
  try { 1..5 | ForEach-Object { [void]$u.Send([byte[]](1, 2, 3), 3, $leakIp, 9); Start-Sleep -Milliseconds 100 } }
  catch { $r.Udp = "refused: $($_.Exception.Message)" } finally { $u.Close() }
  $t = New-Object System.Net.Sockets.TcpClient
  try {
    $a = $t.BeginConnect($leakIp, 80, $null, $null)
    if ($a.AsyncWaitHandle.WaitOne(3000)) {
      try { $t.EndConnect($a); $r.Tcp = 'connected' } catch { $r.Tcp = "refused: $($_.Exception.Message)" }
    } else { $r.Tcp = 'no answer in 3 s' }
  } finally { $t.Close() }
  return $r
}
# Runs the probe while the network card is captured (pktmon, filtered to the probe's address) and returns how
# many packets to that address the card saw; -1 when there is no capture.
function Capture {
  $etl = Join-Path $work 'leak.etl'; $txt = Join-Path $work 'leak.txt'
  Remove-Item $etl, $txt -ErrorAction SilentlyContinue
  $n = -1
  $havePkt = [bool](Get-Command pktmon.exe -ErrorAction SilentlyContinue)
  if ($havePkt) {
    pktmon stop 2>&1 | Out-Null
    pktmon filter remove 2>&1 | Out-Null
    pktmon filter add leak -i $leakIp 2>&1 | Out-Null
    pktmon start --capture --comp nics --pkt-size 0 -f $etl 2>&1 | Out-Null
  }
  $res = Probe
  if ($havePkt) {
    pktmon stop 2>&1 | Out-Null
    pktmon etl2txt $etl -o $txt 2>&1 | Out-Null
    if (Test-Path $txt) {
      # Only a packet that leaves the machine is a leak: the probe address as the DESTINATION. A late answer to an
      # earlier probe ("203.0.113.80.80 > <runner>: Flags [R.]", a reset to a SYN sent while the switch was off) names
      # the probe address as its source and is inbound, whatever the switch does.
      $hits = @(Select-String -Path $txt -Pattern ('>\s*' + [regex]::Escape($leakIp) + '[.:]'))
      # pktmon also lists its own filter in the text; that line is not a packet.
      $hits = @($hits | Where-Object { $_.Line -notmatch 'Microsoft-Windows-PktMon\] Packet Filter' })
      $n = $hits.Count
      $hits | Select-Object -First 3 | ForEach-Object { Write-Host "  capture: $($_.Line.Trim())" }
    }
  }
  return @{ Count = $n; Probe = $res }
}
function WfpDump([string]$name) {
  $f = Join-Path $work "wfp-$name.xml"
  netsh wfp show filters file=$f 2>&1 | Out-Null
  if (Test-Path $f) { return [System.IO.File]::ReadAllText($f) }
  return ''
}
function OurFilters([string]$xml) { return ([regex]::Matches($xml, 'NeroNet kill switch: ')).Count }
function KsState { $s = CtlState; return "$(P $s 'kill_switch')/$(P $s 'kill_switch_mode')" }
# Runs a program to its end with a time limit, its output in a file (never a pipe: a server that a program
# starts would inherit the pipe and keep it open for ever). Returns the exit code; prints the output.
function RunTimed([string]$file, [string[]]$arguments, [int]$seconds = 120) {
  $o = Join-Path $work ("run-" + [guid]::NewGuid().ToString('N') + '.out')
  $e = "$o.err"
  $quoted = $arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $p = Start-Process -FilePath $file -ArgumentList $quoted -PassThru -WindowStyle Hidden -RedirectStandardOutput $o -RedirectStandardError $e
  if (-not $p.WaitForExit($seconds * 1000)) { try { $p.Kill() } catch { }; Write-Host "TIMEOUT after $seconds s: $file $($arguments -join ' ')"; $code = -1 } else { $code = $p.ExitCode }
  Get-Content $o, $e -ErrorAction SilentlyContinue | Select-Object -Last 15 | ForEach-Object { Write-Host "  | $_" }
  return $code
}
function TailLog([string]$path, [int]$n = 40) {
  if (Test-Path $path) { Write-Host "---- $path"; Get-Content $path -Tail $n }
}

# msiexec /qn with a log; returns the exit code and prints the interesting lines of the log when it is not 0.
function MsiRun([string[]]$msiArgs, [string]$what) {
  $script:msiN++
  $log = Join-Path $MsiLogDir ("msi-{0}-{1}.log" -f $script:msiN, $what)
  $p = Start-Process msiexec.exe -ArgumentList ($msiArgs + @('/qn', '/l*v', "`"$log`"")) -Wait -PassThru
  Write-Host "msiexec $what exited with $($p.ExitCode) (log $log)"
  if ($p.ExitCode -ne 0) {
    Select-String -Path $log -Pattern 'Return value 3|error|Custom Action|neronet' | Select-Object -Last 40 | ForEach-Object { Write-Host "  $($_.Line.Trim())" }
  }
  return $p.ExitCode
}
function MachinePath { return [Environment]::GetEnvironmentVariable('Path', 'Machine') }
function PipeUp { return [System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app' }
function NothingLeft([string]$when) {
  $left = @()
  if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { $left += 'service' }
  if (Test-Path $dest) { $left += 'files' }
  if (PipeUp) { $left += 'pipe' }
  if (Test-Path (Join-Path $env:ProgramData 'NeroNet')) { $left += 'state directory' }
  if ((MachinePath) -split ';' | Where-Object { $_.TrimEnd('\') -eq $dest }) { $left += 'PATH entry' }
  if (Test-Path 'HKLM:\SOFTWARE\NeroNet') { $left += 'registry key' }
  if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }) { $left += 'NRPT rule' }
  if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { $left += 'adapter' }
  if ((OurFilters (WfpDump "gone-$($script:msiN)")) -gt 0) { $left += 'WFP filters' }
  $uninst = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'NeroNet' }
  if ($uninst) { $left += 'Add/Remove Programs entry' }
  if ($left.Count -eq 0) { Pass "${when}: nothing is left (service, files, pipe, state directory, PATH entry, registry key, NRPT rule, adapter, WFP filters, Programs entry)" }
  else { Fail "${when}: left behind: $($left -join ', ')" }
}
function SvcPid { return [int](Get-CimInstance Win32_Service -Filter "Name='NeroNetApp'").ProcessId }
function SvcCommandLine { return (Get-CimInstance Win32_Service -Filter "Name='NeroNetApp'").PathName }

# What is needed to tell why a peer that answered a minute ago does not now: the machine's addresses and UDP
# sockets, the console's endpoints for both nodes, the app's own state, and one capture of every packet of the two
# WireGuard ports on every component of the packet path (pktmon, drops included, with their reasons).
function Diag([string]$why) {
  Write-Host "== diagnostics: $why"
  Write-Host '-- addresses'
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $($_.InterfaceAlias) $($_.IPAddress)/$($_.PrefixLength) $($_.AddressState) $($_.SkipAsSource)" }
  Write-Host '-- udp sockets of the two WireGuard ports'
  Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 51820, 51899 } | ForEach-Object { Write-Host "  $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)" }
  Write-Host '-- the console, for both nodes'
  try { Write-Host (Driver 'endpoints' $nodeId) } catch { Write-Host "  endpoints: $_" }
  Write-Host '-- the app'
  Write-Host (Ctl 'state')
  Write-Host '-- the peer node, its own log (netmap, preshared key, dropped packets, handshakes)'
  Get-Content (Join-Path $work 'peer.err') -ErrorAction SilentlyContinue | Where-Object { $_ -match 'Netmap|PSK|invalid|replay|Received handshake|transport\]|Failed|keepalive' } | Select-Object -Last 40 | ForEach-Object { Write-Host "  $_" }
  $etl = Join-Path $work 'diag.etl'; $txt = Join-Path $work 'diag.txt'
  Remove-Item $etl, $txt -ErrorAction SilentlyContinue
  if (Get-Command pktmon.exe -ErrorAction SilentlyContinue) {
    pktmon stop 2>&1 | Out-Null
    pktmon filter remove 2>&1 | Out-Null
    pktmon filter add wg1 -p 51820 2>&1 | Out-Null
    pktmon filter add wg2 -p 51899 2>&1 | Out-Null
    pktmon start --capture --comp all --type all --pkt-size 0 -f $etl 2>&1 | Out-Null
    $r = PeerEcho "${peerAddr}:$echoPort" 'diag'
    Start-Sleep -Seconds 12
    pktmon stop 2>&1 | Out-Null
    pktmon etl2txt $etl -o $txt 2>&1 | Out-Null
    Write-Host "-- capture of UDP 51820/51899 during one more attempt (echo: $($r.Out))"
    if (Test-Path $txt) {
      $lines = @(Get-Content $txt | Where-Object { $_ -match 'Drop|Reason|5182[0-9]|51899' })
      Write-Host "  $($lines.Count) lines"
      $lines | Select-Object -First 80 | ForEach-Object { Write-Host "  $($_.Trim())" }
    }
  }
}

try {
  Step 'PostgreSQL and the backend'
  Write-Host "work directory $work"
  $pgbin = PgBin
  $pgdata = Join-Path $work 'pgdata'
  Set-Content -Path (Join-Path $work 'pwfile') -Value $pgPass -NoNewline
  if ((RunTimed (Join-Path $pgbin 'initdb.exe') @('-D', $pgdata, '-U', 'neronet', '--pwfile', (Join-Path $work 'pwfile'), '--auth=scram-sha-256', '-E', 'UTF8') 120) -ne 0) { throw 'initdb failed' }
  if ((RunTimed (Join-Path $pgbin 'pg_ctl.exe') @('-D', $pgdata, '-o', "-p $pgPort -c listen_addresses=127.0.0.1", '-l', (Join-Path $work 'postgres.log'), '-w', 'start') 120) -ne 0) { TailLog (Join-Path $work 'postgres.log'); throw 'PostgreSQL did not start' }
  $env:PGPASSWORD = $pgPass
  if ((RunTimed (Join-Path $pgbin 'createdb.exe') @('-h', '127.0.0.1', '-p', "$pgPort", '-U', 'neronet', 'neronet_db') 60) -ne 0) { throw 'createdb failed' }
  Pass "PostgreSQL (initdb, pg_ctl) on 127.0.0.1:$pgPort, $((Get-Item (Join-Path $pgbin 'postgres.exe')).VersionInfo.ProductVersion)"

  Push-Location (Join-Path $Repo 'console\backend')
  if ((RunTimed (Get-Command npm.cmd).Source @('ci', '--no-audit', '--no-fund') 300) -ne 0) { throw 'npm ci failed' }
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
    -ArgumentList '-control-url', $console, '-dataplane', 'netstack', '-overlay-echo-port', "$echoPort", '-wg-listen-port', '51899', '-identity', (Join-Path $work 'peer.key'), '-socks-addr', '127.0.0.1:1081', '-http-addr', '127.0.0.1:8088' `
    -RedirectStandardOutput $peerOut -RedirectStandardError $peerErr
  Remove-Item Env:\SOVEREIGN_REGISTRATION_TOKEN
  Pass 'sovereign-node started (netstack, WireGuard on UDP 51899, overlay echo on 9999)'

  $appd = Join-Path $dest 'neronet-appd.exe'
  if ($Msi) {
    Step 'install the service with the MSI'
    if ((MsiRun @('/i', "`"$Msi`"", "CONTROLURL=$console", 'DEVICENAME=ci-runner') 'install') -ne 0) { throw 'the MSI did not install' }
    $installedMsi = $Msi
    $serviceInstalled = $true
    if ((Get-Service NeroNetApp).Status -eq 'Running') { Pass 'the MSI installed the service and started it' } else { throw 'the service is not running after the MSI' }
  } else {
    Step 'install the service'
    New-Item -ItemType Directory -Force $dest | Out-Null
    foreach ($f in 'neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') { Copy-Item (Join-Path $Bin $f) $dest -Force }
    & $appd install -control-url $console -name ci-runner
    if ($LASTEXITCODE -ne 0) { throw 'install failed' }
    $serviceInstalled = $true
    & $appd start
    if ($LASTEXITCODE -ne 0) { throw 'start failed' }
  }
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

  # ---------------------------------------------------------------------------------------------------------------
  # The direct exit (ADR 0032 addendum) on Windows. Two more peers run as exits (the exit bridge), on one computer with
  # the app, so what can and cannot be shown is bounded by that: the exit's own dial to a public address would follow the
  # app's routes into the adapter again (see the ADR), so this section proves what the app does to THIS computer -
  # routes, DNS, the kill switch, and that no packet of an ordinary process leaves the network card - and not what a
  # remote server sees. Counting is on the network card (pktmon), outbound packets only, from the source ports of the
  # probe (40001-40009, below the dynamic range, so no other program uses them).
  Step 'two peers as exits, and the exit chosen in the app'
  $havePkt = [bool](Get-Command pktmon.exe -ErrorAction SilentlyContinue)
  Write-Host "pktmon available: $havePkt"
  $dnsLog = Join-Path $work 'exitdns.log'
  Set-Content -Path $dnsLog -Value '' -NoNewline
  $procs += Start-Process -FilePath node -ArgumentList (Join-Path $Repo 'scripts\ci\fake-dns.mjs'), '127.0.0.1', '5399', $dnsLog -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $work 'fakedns.out') -RedirectStandardError (Join-Path $work 'fakedns.err')
  $exitProcs = @{}
  $exitSpec = @(@{ n = 'a'; wg = 51898; socks = 1082; http = 8089 }, @{ n = 'b'; wg = 51897; socks = 1083; http = 8090 })
  $env:SOVEREIGN_REGISTRATION_TOKEN = $regToken
  $env:SOVEREIGN_EXIT_DNS = '127.0.0.1:5399'
  foreach ($e in $exitSpec) {
    $p = Start-Process -FilePath (Join-Path $Bin 'sovereign-node.exe') -WorkingDirectory $work -PassThru -WindowStyle Hidden `
      -ArgumentList '-control-url', $console, '-dataplane', 'netstack', '-enable-exit=true', '-wg-listen-port', "$($e.wg)", '-identity', (Join-Path $work "exit-$($e.n).key"), '-socks-addr', "127.0.0.1:$($e.socks)", '-http-addr', "127.0.0.1:$($e.http)" `
      -RedirectStandardOutput (Join-Path $work "exit-$($e.n).out") -RedirectStandardError (Join-Path $work "exit-$($e.n).err")
    $procs += $p; $exitProcs[$e.n] = $p
  }
  Remove-Item Env:\SOVEREIGN_REGISTRATION_TOKEN; Remove-Item Env:\SOVEREIGN_EXIT_DNS
  [void](Driver 'selfservice')
  $exitIds = @()
  for ($i = 0; $i -lt 90 -and $exitIds.Count -lt 2; $i++) {
    $o = Ctl 'exits'
    # The exits are the entries of "exits"; the app's own state in the same answer has a node_id too.
    $exitIds = @()
    try { $exitIds = @(($o | ConvertFrom-Json).exits.exits | ForEach-Object { $_.node_id }) } catch { }
    if ($exitIds.Count -lt 2) { Start-Sleep -Seconds 1 }
  }
  if ($exitIds.Count -ge 2 -and $o -match '"can_choose":true') { Pass "the console offers both exits: $($exitIds -join ', ')" } else { Fail "exits offered: $o"; throw 'no exits to choose' }
  $xa = $exitIds[0]; $xb = $exitIds[1]
  function ExitState { $s = CtlState; return @{ Node = (P $s 'exit_node_id'); Status = (P $s 'exit_status'); Ks = (P $s 'kill_switch'); Lan = (P $s 'allow_lan'); Names = (P $s 'names') } }
  function WaitExitStatus([string]$want, [int]$seconds) {
    for ($i = 0; $i -lt $seconds; $i += 2) { if ((ExitState).Status -eq $want) { return $true }; Start-Sleep -Seconds 2 }
    return $false
  }
  # What the probe is: an ordinary process, fixed source ports. Only outbound packets from those ports to the address are
  # counted on the card; late inbound answers name the address as their source and are not.
  $leakPorts = '4000[1-9]'
  function ExitProbe([string]$ip, [int]$port) {
    $u = New-Object System.Net.Sockets.UdpClient(40001)
    try { 1..5 | ForEach-Object { [void]$u.Send([byte[]](1, 2, 3), 3, $ip, $port); Start-Sleep -Milliseconds 100 } } catch { } finally { $u.Close() }
    $t = New-Object System.Net.Sockets.TcpClient((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 40002)))
    $r = 'no answer'
    try {
      $a = $t.BeginConnect($ip, $port, $null, $null)
      if ($a.AsyncWaitHandle.WaitOne(3000)) { try { $t.EndConnect($a); $r = 'connected' } catch { $r = "refused: $($_.Exception.Message)" } }
    } finally { $t.Close() }
    return $r
  }
  # Asks the fake resolver directly (127.0.0.1:5399) for inet-echo.test, to tell a broken resolver from a broken path.
  function FakeDnsAsk {
    $q = [byte[]](0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00) + [byte[]](9) + [System.Text.Encoding]::ASCII.GetBytes('inet-echo') + [byte[]](4) + [System.Text.Encoding]::ASCII.GetBytes('test') + [byte[]](0, 0, 1, 0, 1)
    $u = New-Object System.Net.Sockets.UdpClient
    try {
      $u.Client.ReceiveTimeout = 2000
      [void]$u.Send($q, $q.Length, '127.0.0.1', 5399)
      $ep = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
      $r = $u.Receive([ref]$ep)
      return "answer of $($r.Length) bytes, last four: $($r[-4..-1] -join '.')"
    } catch { return "no answer: $($_.Exception.Message)" } finally { $u.Close() }
  }
  # Runs an action while the card is captured, filtered to one address; returns the outbound packets counted (-1: no pktmon).
  function CardCount([string]$ip, [scriptblock]$action, [string]$pattern) {
    if (-not $havePkt) { & $action | Out-Null; return -1 }
    $etl = Join-Path $work 'card.etl'; $txt = Join-Path $work 'card.txt'
    Remove-Item $etl, $txt -ErrorAction SilentlyContinue
    pktmon stop 2>&1 | Out-Null
    pktmon filter remove 2>&1 | Out-Null
    pktmon filter add card -i $ip 2>&1 | Out-Null
    pktmon start --capture --comp nics --pkt-size 0 -f $etl 2>&1 | Out-Null
    & $action | Out-Null
    Start-Sleep -Seconds 1
    pktmon stop 2>&1 | Out-Null
    pktmon etl2txt $etl -o $txt 2>&1 | Out-Null
    if (-not (Test-Path $txt)) { return -1 }
    $hits = @(Select-String -Path $txt -Pattern $pattern | Where-Object { $_.Line -notmatch 'Microsoft-Windows-PktMon\] Packet Filter' })
    $hits | Select-Object -First 2 | ForEach-Object { Write-Host "  card: $($_.Line.Trim())" }
    return $hits.Count
  }
  # 'ethertype' is on the lines of the network card (an Ethernet frame) and not on those of the Wintun adapter, which pktmon also
  # lists as a NIC: a packet read from the tunnel interface is the exit working, not a leak.
  $leakPattern = 'ethertype IPv4.*' + "\.$leakPorts\s*>\s*" + [regex]::Escape($leakIp) + '[.:]'
  function RouteTable { return ((Get-NetRoute -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -ne 'nero0' } | Sort-Object InterfaceAlias, DestinationPrefix, NextHop | ForEach-Object { "$($_.InterfaceAlias) $($_.DestinationPrefix) $($_.NextHop) $($_.RouteMetric)" }) -join "`n") }
  function NrptOurs { return @(Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' } | ForEach-Object { ($_.Namespace -join ',') + '>' + ($_.NameServers -join ',') }) -join ';' }

  $o = Ctl 'killswitch' 'auto'
  if ((ExitState).Ks -ne 'armed') { Pass 'with no exit the automatic kill switch is not armed' } else { Fail 'armed with no exit' }
  $routesBefore = RouteTable
  $nrptBefore = NrptOurs
  $lanIp = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Where-Object { $_.InterfaceAlias -ne 'nero0' } | Sort-Object RouteMetric | Select-Object -First 1).NextHop
  Write-Host "the card's gateway, used as a host of the local network: $lanIp"
  # Red first: with no exit the same probe puts packets on the card, and the name of the exit's resolver is not known.
  $c0 = CardCount $leakIp { ExitProbe $leakIp 9 } $leakPattern
  if ($havePkt) { if ($c0 -gt 0) { Pass "(red first) with no exit the ordinary probe's packets reach the card: $c0 counted" } else { Fail 'the card counted nothing with no exit: a zero later would prove nothing' } }
  $phys = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Where-Object { $_.InterfaceAlias -ne 'nero0' } | Sort-Object RouteMetric | Select-Object -First 1).InterfaceAlias
  $resolver = @((Get-DnsClientServerAddress -InterfaceAlias $phys -AddressFamily IPv4).ServerAddresses)[0]
  Write-Host "the network's own resolver: $resolver (on $phys)"
  $dnsPattern = 'ethertype IPv4.*>\s*' + [regex]::Escape($resolver) + '\.53'
  $d0 = CardCount $resolver { try { [void][System.Net.Dns]::GetHostAddresses('inet-echo.test') } catch { } } $dnsPattern
  if ($havePkt) { if ($d0 -gt 0) { Pass "(red first) with no exit a lookup puts DNS packets on the card for the network's resolver: $d0" } else { Fail 'no DNS packet counted with no exit' } }
  $dnsAnswered = $false
  try { $dnsAnswered = [bool][System.Net.Dns]::GetHostAddresses('inet-echo.test') } catch { }
  if (-not $dnsAnswered) { Pass 'with no exit the name only the exit resolver knows does not resolve' } else { Fail 'inet-echo.test resolved with no exit' }

  # Choose exit a.
  $o = Ctl 'exit' $xa
  Write-Host $o
  if (WaitExitStatus 'answering' 120) { Pass "the exit answers: it completed a WireGuard handshake (exit_status answering), exit $xa" } else { Fail "the exit never answered: $(Ctl 'state')" }
  $es = ExitState
  if ($es.Node -eq $xa) { Pass "the state names the exit: $xa" } else { Fail "state: $($es.Node)" }
  if ($es.Ks -eq 'armed') { Pass 'the automatic kill switch armed itself with the exit' } else { Fail "kill switch with an exit: $($es.Ks)" }
  $r4 = @(Get-NetRoute -InterfaceAlias nero0 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in '0.0.0.0/1', '128.0.0.0/1', '::/1', '8000::/1' })
  if ($r4.Count -eq 4) { Pass 'four routes of ours on nero0: 0.0.0.0/1, 128.0.0.0/1, ::/1, 8000::/1' } else { Fail "routes on nero0: $(($r4 | ForEach-Object { $_.DestinationPrefix }) -join ',')" }
  $best = (Find-NetRoute -RemoteIPAddress $leakIp -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias } | Select-Object -First 1).InterfaceAlias
  if ($best -eq 'nero0') { Pass "the best route to $leakIp is on nero0" } else { Fail "the best route to $leakIp is on $best" }
  $def = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Where-Object { $_.InterfaceAlias -ne 'nero0' })
  if ($def.Count -ge 1) { Pass "the network's default route is untouched ($($def[0].InterfaceAlias), metric $($def[0].RouteMetric))" } else { Fail 'the default route is gone' }
  if ((RouteTable) -eq $routesBefore) { Pass 'every route of every other adapter is as before the exit' } else { Fail 'routes of other adapters changed' }
  if ((NrptOurs) -eq '.>100.100.100.100') { Pass 'DNS: one NRPT rule of ours, namespace "." to 100.100.100.100' } else { Fail "NRPT rules of ours: $(NrptOurs)" }
  if ($es.Names -and $es.Names.status -eq 'ok') { Pass 'the app reports names as set up' } else { Fail "names: $($es.Names | ConvertTo-Json -Compress)" }
  $r = PeerEcho "${peerAddr}:$echoPort" 'with-exit'
  if ($r.Ok) { Pass "the mesh peer is still reachable with the exit on: $($r.Out)" } else { Fail "the peer is not reachable with the exit on: $($r.Out)" }

  # DNS through the exit, with the kill switch armed (the resolver is reached through the tunnel interface).
  $addrs = $null
  for ($i = 0; $i -lt 20 -and -not $addrs; $i++) { try { $addrs = [System.Net.Dns]::GetHostAddresses('inet-echo.test') | ForEach-Object { $_.IPAddressToString } } catch { Start-Sleep -Milliseconds 500 } }
  if ($addrs -contains '198.51.100.80') { Pass "DNS through the exit: inet-echo.test resolves to 198.51.100.80, a name only the exit's resolver knows" } else {
    Fail "inet-echo.test: $addrs"
    Write-Host '-- diagnostics: DNS through the exit'
    try { Resolve-DnsName -Name inet-echo.test -Server 100.100.100.100 -DnsOnly -Type A -ErrorAction Stop | ForEach-Object { Write-Host "  Resolve-DnsName @100.100.100.100: $($_.IPAddress)" } } catch { Write-Host "  Resolve-DnsName @100.100.100.100: $($_.Exception.Message)" }
    try { Resolve-DnsName -Name inet-echo.test -DnsOnly -Type A -ErrorAction Stop | ForEach-Object { Write-Host "  Resolve-DnsName (system): $($_.IPAddress)" } } catch { Write-Host "  Resolve-DnsName (system): $($_.Exception.Message)" }
    Write-Host "  fake DNS asked directly: $(FakeDnsAsk)"
    Get-NetIPAddress -InterfaceAlias nero0 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  nero0 address: $($_.IPAddress) $($_.AddressState)" }
    Get-NetRoute -DestinationPrefix '100.100.100.100/32' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  route to the resolver: $($_.InterfaceAlias) $($_.NextHop)" }
    foreach ($f in 'exit-a.err', 'exit-a.out', 'fakedns.err') { TailLog (Join-Path $work $f) 25 }
  }
  if ((Get-Content $dnsLog) -contains 'inet-echo.test') { Pass "the exit's own upstream resolver saw the name" } else { Fail 'the exit resolver did not see inet-echo.test' }
  $d1 = CardCount $resolver { try { [void][System.Net.Dns]::GetHostAddresses('example-lookup.test') } catch { } } $dnsPattern
  if ($havePkt) { if ($d1 -eq 0) { Pass "no DNS query reached the network's resolver on the card (0 with the exit on, $d0 with none)" } else { Fail "$d1 DNS packets left for the network's resolver" } }

  Step 'the local network: refused while denied, let through after allow (kill switch armed)'
  $l0 = CardCount $lanIp { ExitProbe $lanIp 8080 } ('ethertype IPv4.*\s>\s*' + [regex]::Escape($lanIp) + '[.:]')
  if ($havePkt) { if ($l0 -eq 0) { Pass "LAN denied (the default): no packet for $lanIp left the card" } else { Fail "LAN denied: $l0 packets for the local network left" } }
  $o = Ctl 'lan' 'allow'
  Start-Sleep -Seconds 2
  $l1 = CardCount $lanIp { ExitProbe $lanIp 8080 } ('ethertype IPv4.*\s>\s*' + [regex]::Escape($lanIp) + '[.:]')
  if ($havePkt) { if ($l1 -gt 0) { Pass "LAN allowed: packets for $lanIp leave the card ($l1 counted)" } else { Fail 'after lan allow no packet for the local network left the card' } }
  if ((CtlState).allow_lan -eq $true) { Pass 'the state says the LAN is allowed' } else { Fail 'allow_lan missing from the state' }
  $o = Ctl 'lan' 'deny'
  Start-Sleep -Seconds 2
  $l2 = CardCount $lanIp { ExitProbe $lanIp 8080 } ('ethertype IPv4.*\s>\s*' + [regex]::Escape($lanIp) + '[.:]')
  if ($havePkt) { if ($l2 -eq 0) { Pass 'lan deny: refused again, nothing left the card' } else { Fail "after lan deny $l2 packets left" } }

  Step 'nothing leaves the network card: two switches of exit and the death of an exit (routes alone, kill switch off)'
  # The routes must hold by themselves: the switch is turned off for this part, so a leak would not be hidden by it.
  $o = Ctl 'killswitch' 'off'
  Start-Sleep -Seconds 2
  if ((ExitState).Ks -eq 'off') { Pass 'kill switch off for the measurement, the exit still on' } else { Fail "kill switch: $((ExitState).Ks)" }
  $script:swNode = @()
  $c1 = CardCount $leakIp {
    ExitProbe $leakIp 9
    Ctl 'exit' $xb | Out-Null; $script:swNode += (ExitState).Node
    ExitProbe $leakIp 9
    Ctl 'exit' $xa | Out-Null; $script:swNode += (ExitState).Node
    ExitProbe $leakIp 9
  } $leakPattern
  if ($script:swNode[0] -eq $xb -and $script:swNode[1] -eq $xa) { Pass 'switched to the other exit and back without coming down' } else { Fail "switch: $($script:swNode -join ',')" }
  if ($havePkt) { if ($c1 -eq 0) { Pass "through two switches of exit no packet of the probe left the card: 0 (it was $c0 with no exit)" } else { Fail "$c1 packets left the card during the switches" } }
  $r4 = @(Get-NetRoute -InterfaceAlias nero0 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in '0.0.0.0/1', '128.0.0.0/1' })
  if ($r4.Count -eq 2) { Pass 'the routes were in place after the switches' } else { Fail 'routes after the switches' }
  Stop-Process -Id $exitProcs['a'].Id -Force -ErrorAction SilentlyContinue
  Write-Host 'exit a stopped; probing for 40 s'
  $c2 = CardCount $leakIp { 1..4 | ForEach-Object { ExitProbe $leakIp 9; Start-Sleep -Seconds 6 } } $leakPattern
  if ($havePkt) { if ($c2 -eq 0) { Pass "with the exit dead not one packet of the probe left the card: 0 (nothing falls back to the open network)" } else { Fail "$c2 packets left the card with the exit dead" } }
  if (@('active', 'answering', 'not_answering') -contains (ExitState).Status) { Pass "exit_status with the exit dead: $((ExitState).Status)" } else { Fail "exit_status: $((ExitState).Status)" }
  $r4 = @(Get-NetRoute -InterfaceAlias nero0 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in '0.0.0.0/1', '128.0.0.0/1' })
  if ($r4.Count -eq 2) { Pass 'the routes stay while the exit is dead' } else { Fail 'the routes were removed with the exit dead' }
  $o = Ctl 'exit' $xb
  if (WaitExitStatus 'answering' 120) { Pass 'choosing the other exit while one is dead works: it answers' } else { Fail "after moving to the live exit: $(Ctl 'state')" }
  $o = Ctl 'killswitch' 'auto'
  Start-Sleep -Seconds 2
  if ((ExitState).Ks -eq 'armed') { Pass 'mode auto again: armed with the exit still on' } else { Fail "kill switch: $((ExitState).Ks)" }

  Step 'clear the exit: routes, DNS and the kill switch are as before'
  $o = Ctl 'exit' ''
  Write-Host $o
  Start-Sleep -Seconds 3
  $es = ExitState
  if (-not $es.Node -and -not $es.Status) { Pass 'the state has no exit' } else { Fail "state after clearing: $($es.Node) $($es.Status)" }
  if ($es.Ks -ne 'armed') { Pass 'the automatic kill switch disarmed itself' } else { Fail 'still armed after clearing' }
  $r4 = @(Get-NetRoute -InterfaceAlias nero0 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in '0.0.0.0/1', '128.0.0.0/1', '::/1', '8000::/1' })
  if ($r4.Count -eq 0) { Pass 'no route of the exit is left' } else { Fail "routes left: $(($r4 | ForEach-Object { $_.DestinationPrefix }) -join ',')" }
  if ((RouteTable) -eq $routesBefore) { Pass 'the routing table of the other adapters is exactly as before the exit' } else { Fail 'routes differ after clearing' }
  if ((NrptOurs) -eq $nrptBefore) { Pass "the NRPT rules of ours are as before ('$nrptBefore')" } else { Fail "NRPT rules of ours: '$(NrptOurs)' (before '$nrptBefore')" }
  $still = $false
  try { $still = [bool][System.Net.Dns]::GetHostAddresses('inet-echo.test') } catch { }
  if (-not $still) { Pass 'DNS is the network''s own again: the exit resolver''s name no longer resolves' } else { Fail 'inet-echo.test still resolves after clearing' }
  $c3 = CardCount $leakIp { ExitProbe $leakIp 9 } $leakPattern
  if ($havePkt) { if ($c3 -gt 0) { Pass "(and the card counts again: $c3 packets leave the normal way now that there is no exit)" } else { Fail 'the card counted nothing after clearing' } }
  $r = PeerEcho "${peerAddr}:$echoPort" 'after-exit'
  if ($r.Ok) { Pass "the mesh peer is reachable after clearing: $($r.Out)" } else { Fail "after clearing: $($r.Out)" }
  foreach ($e in $exitProcs.Values) { Stop-Process -Id $e.Id -Force -ErrorAction SilentlyContinue }

  Step 'kill switch on Windows Filtering Platform: off, lockdown with the tunnel up and down, a restart, off again'
  $havePkt = [bool](Get-Command pktmon.exe -ErrorAction SilentlyContinue)
  Write-Host "pktmon available: $havePkt"
  if ((KsState) -eq 'off/auto') { Pass 'kill switch is off, mode auto, before the test' } else { Fail "kill switch state before: $(KsState)" }
  $base = Capture
  # Late answers to the probe's SYN (resets, ICMP) may still arrive; they are inbound and not counted, but let them settle.
  Start-Sleep -Seconds 3
  Write-Host "off: probe $($base.Probe | ConvertTo-Json -Compress), packets to $leakIp seen on the card: $($base.Count)"
  if ($havePkt) {
    if ($base.Count -gt 0) { Pass "off: the probe's packets leave through the network card ($($base.Count) captured), so the probe is a real one" } else { Fail 'off: the capture saw no packet of the probe: it would prove nothing' }
  }
  if ((OurFilters (WfpDump 'off')) -eq 0) { Pass 'off: the platform holds no filter of ours' } else { Fail 'off: filters of ours are in place' }

  $o = Ctl 'killswitch' 'lockdown'
  Write-Host $o
  if ((KsState) -eq 'armed/lockdown') { Pass 'lockdown with the tunnel up: the app reports armed' } else { Fail "after lockdown: $(KsState)" }
  $dump = WfpDump 'lockdown'
  $nf = OurFilters $dump
  if ($nf -ge 8) { Pass "lockdown: $nf filters of ours in the platform (IPv4 and IPv6 layers)" } else { Fail "lockdown: only $nf filters of ours" }
  $exe = Select-String -InputObject $dump -Pattern 'neronet-appd\.exe' -AllMatches
  if ($exe) { Pass 'lockdown: a filter matches the service by its program (neronet-appd.exe)' } else { Fail 'lockdown: no filter names the service program' }
  $arm = Capture
  Write-Host "lockdown, tunnel up: probe $($arm.Probe | ConvertTo-Json -Compress), packets seen: $($arm.Count)"
  if ($arm.Probe.Tcp -like 'refused*') { Pass "lockdown, tunnel up: the ordinary process cannot connect out ($($arm.Probe.Tcp))" } else { Fail "lockdown: the probe was not refused: $($arm.Probe.Tcp)" }
  if ($havePkt) { if ($arm.Count -eq 0) { Pass "lockdown, tunnel up: no packet to $leakIp reached the network card (0 of $($base.Count) that left with the switch off)" } else { Fail "lockdown: $($arm.Count) packets left" } }
  $r = PeerEcho "${peerAddr}:$echoPort" 'under-lockdown'
  if ($r.Ok) { Pass "lockdown: the peer is still reachable through the tunnel interface: $($r.Out)" } else { Fail "lockdown: the peer is not reachable: $($r.Out)" }
  $r = PeerEcho "$label.mesh:$echoPort" 'by-name-lockdown'
  if ($r.Ok) { Pass "lockdown: the peer is still reachable by name: $($r.Out)" } else { Fail "lockdown, by name: $($r.Out)" }

  $o = Ctl 'disconnect'
  if (WaitPhase 'disconnected' 30) { Pass 'disconnected under lockdown' } else { Fail "disconnect under lockdown: $(Ctl 'state')" }
  Start-Sleep -Seconds 2
  if ((KsState) -eq 'blocking/lockdown') { Pass 'lockdown with the tunnel down: the app reports blocking' } else { Fail "tunnel down: $(KsState)" }
  $down = Capture
  Write-Host "lockdown, tunnel down: probe $($down.Probe | ConvertTo-Json -Compress), packets seen: $($down.Count)"
  if ($down.Probe.Tcp -like 'refused*') { Pass "lockdown, tunnel down: the ordinary process cannot connect out ($($down.Probe.Tcp))" } else { Fail "tunnel down: the probe was not refused: $($down.Probe.Tcp)" }
  if ($havePkt) { if ($down.Count -eq 0) { Pass "lockdown, tunnel down: no packet to $leakIp reached the network card" } else { Fail "tunnel down: $($down.Count) packets left" } }
  if (CtlState) { Pass 'the service still answers on its pipe under lockdown' } else { Fail 'the service does not answer under lockdown' }

  & $appd stop
  if ([System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\neronet-app') { Fail 'the pipe is still there after stop' } else { Pass 'service stopped' }
  if ((OurFilters (WfpDump 'stopped')) -ge 8) { Pass 'lockdown holds with the service stopped: its filters are still in the platform' } else { Fail 'the filters went away with the service' }
  $stopped = Capture
  if ($stopped.Probe.Tcp -like 'refused*' -and (-not $havePkt -or $stopped.Count -eq 0)) { Pass 'service stopped: the probe is still refused and nothing left the card' } else { Fail "service stopped: probe $($stopped.Probe | ConvertTo-Json -Compress), packets $($stopped.Count)" }
  & $appd start
  $s = $null
  for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
  # The service resumes the tunnel by itself, so by the time it answers the state may already be armed.
  if (@('blocking/lockdown', 'armed/lockdown') -contains (KsState)) { Pass "service started again: lockdown is back from the stored mode ($(KsState))" } else { Fail "after the restart: $(KsState)" }

  # The service's own traffic under lockdown: it can bring the tunnel up again and the tunnel carries traffic.
  # Asked at once, whatever the service is doing after its start (it may be connecting by itself).
  $o = Ctl 'connect'; Write-Host $o
  if (WaitPhase 'connected' 60) { Pass 'under lockdown the service reconnects the tunnel (its own traffic passes)' } else { Fail "reconnect under lockdown: $(Ctl 'state')" }
  $r = $null
  for ($i = 0; $i -lt 60; $i += 3) { $r = PeerEcho "${peerAddr}:$echoPort" 'after-restart'; if ($r.Ok) { break }; Start-Sleep -Seconds 3 }
  if ($r.Ok) { Pass "lockdown after restart and reconnect: the peer is reachable: $($r.Out)" } else { Fail "after restart: the peer is not reachable: $($r.Out)"; Diag 'after restart' }
  $again = Capture
  if ($again.Probe.Tcp -like 'refused*' -and (-not $havePkt -or $again.Count -eq 0)) { Pass 'lockdown, tunnel up again: the ordinary process is still refused' } else { Fail "tunnel up again: probe $($again.Probe | ConvertTo-Json -Compress), packets $($again.Count)" }

  # The same restart again and again, to see how often the peer stays unreachable after one.
  if ($RestartLoops -gt 0) {
    $okRounds = 0; $diagDone = $false
    for ($k = 1; $k -le $RestartLoops; $k++) {
      Step "restart round $k of $RestartLoops (lockdown armed: $(KsState))"
      & $appd stop
      & $appd start
      $s = $null
      for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
      $o = Ctl 'connect'
      $t0 = Get-Date
      $up = WaitPhase 'connected' 60
      $r = @{ Ok = $false; Out = 'no tunnel' }
      if ($up) {
        for ($i = 0; $i -lt 90; $i += 3) { $r = PeerEcho "${peerAddr}:$echoPort" "round-$k"; if ($r.Ok) { break }; Start-Sleep -Seconds 3 }
      }
      $secs = [int]((Get-Date) - $t0).TotalSeconds
      if ($r.Ok) { $okRounds++; Pass "round ${k}: the peer answered $secs s after connect" }
      else {
        Fail "round ${k}: the peer did not answer in $secs s: $($r.Out)"
        if (-not $diagDone) { $diagDone = $true; Diag "round $k" }
      }
    }
    Write-Host "RESTART LOOPS: $okRounds of $RestartLoops rounds reached the peer"
  }

  $o = Ctl 'killswitch' 'off'
  if ((KsState) -eq 'off/off') { Pass 'kill switch turned off' } else { Fail "after off: $(KsState)" }
  if ((OurFilters (WfpDump 'removed')) -eq 0) { Pass 'off: every filter of ours is gone from the platform' } else { Fail 'off: filters of ours are left' }
  $after = Capture
  Write-Host "off again: probe $($after.Probe | ConvertTo-Json -Compress), packets seen: $($after.Count)"
  if ($after.Probe.Tcp -notlike 'refused*' -and (-not $havePkt -or $after.Count -gt 0)) { Pass "off again: the probe leaves the machine as at the start ($($after.Count) packets captured)" } else { Fail "off again: probe $($after.Probe | ConvertTo-Json -Compress), packets $($after.Count)" }
  $r = PeerEcho "${peerAddr}:$echoPort" 'after-off'
  if ($r.Ok) { Pass "off: the tunnel is untouched, the peer is reachable: $($r.Out)" } else { Fail "after off: $($r.Out)" }

  # Stress: the filters are built by a direct binding of the platform's API (pkg/killswitch, no Go pointer in
  # memory the platform reads). The service is restarted with a collector that runs all the time (GOGC=1) and
  # the runtime's pointer checks on (the environment is read by the service control manager from the
  # service's registry key), then switched between lockdown and off 300 times; it must be the same process
  # at the end, still answering, and the probe must be refused in lockdown and pass with the switch off.
  Step 'kill switch stress: 300 lockdown/off cycles, GOGC=1, GODEBUG=invalidptr=1,cgocheck=1'
  $svcKey = 'HKLM:\SYSTEM\CurrentControlSet\Services\NeroNetApp'
  Set-ItemProperty -Path $svcKey -Name Environment -Type MultiString -Value @('GOGC=1', 'GODEBUG=invalidptr=1,cgocheck=1')
  & $appd stop
  & $appd start
  $s = $null
  for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
  if (-not $s) { Fail 'stress: the service does not answer after the restart with GOGC=1' }
  # The service resumes the tunnel at start and a mode change waits for that; let it finish first.
  if (-not (WaitPhase 'connected' 90)) { Fail "stress: the tunnel did not come back after the restart: $(Ctl 'state')" }
  $svcLog = Get-Content (Join-Path $state 'service.log') -ErrorAction SilentlyContinue
  if ($svcLog -match 'running \(GOGC="1" GODEBUG="invalidptr=1,cgocheck=1"\)') { Pass 'stress: the service runs with GOGC=1 and GODEBUG=invalidptr=1,cgocheck=1 (its own log line)' } else { Fail 'stress: the service did not take the environment' }
  function SvcProc { $id = (Get-CimInstance Win32_Service -Filter "Name='NeroNetApp'").ProcessId; if ($id) { return Get-Process -Id $id -ErrorAction SilentlyContinue } return $null }
  $p0 = SvcProc
  Write-Host "stress: service pid $($p0.Id), handles $($p0.HandleCount), working set $([int]($p0.WorkingSet64 / 1MB)) MB, threads $($p0.Threads.Count)"
  $cycles = 300; $stressOk = $true; $t0 = Get-Date
  for ($i = 1; $i -le $cycles -and $stressOk; $i++) {
    foreach ($m in 'lockdown', 'off') {
      $o = Ctl 'killswitch' $m
      if ($o -notmatch '"ok":true') { $stressOk = $false; Write-Host "stress cycle $i ($m): $o"; break }
    }
    if ($i % 50 -eq 0) { Write-Host "stress: $i cycles, $([int]((Get-Date) - $t0).TotalSeconds) s" }
  }
  $secs = [int]((Get-Date) - $t0).TotalSeconds
  $p1 = SvcProc
  Write-Host "stress: $($i - 1) cycles in $secs s; service pid $($p1.Id), handles $($p1.HandleCount), working set $([int]($p1.WorkingSet64 / 1MB)) MB, threads $($p1.Threads.Count)"
  if ($stressOk -and $p1 -and $p0 -and $p1.Id -eq $p0.Id -and (KsState) -eq 'off/off') { Pass "stress: $cycles lockdown/off cycles in $secs s, the service stayed up (same process, pid $($p1.Id)) and answers" } else { Fail "stress: ok=$stressOk, pid $($p0.Id) -> $($p1.Id), state $(KsState)" }
  if ($p0 -and $p1 -and $p1.HandleCount -le $p0.HandleCount + 50) { Pass "stress: no handle leak ($($p0.HandleCount) -> $($p1.HandleCount) handles)" } else { Fail "stress: handles $($p0.HandleCount) -> $($p1.HandleCount)" }
  if ((OurFilters (WfpDump 'stress-off')) -eq 0) { Pass 'stress: with the switch off after the cycles the platform holds no filter of ours' } else { Fail 'stress: filters of ours are left after the last off' }
  $o = Ctl 'killswitch' 'lockdown'
  $sl = Capture
  Write-Host "stress, lockdown at the end: probe $($sl.Probe | ConvertTo-Json -Compress), packets seen: $($sl.Count)"
  if ((OurFilters (WfpDump 'stress-lockdown')) -ge 8 -and $sl.Probe.Tcp -like 'refused*' -and (-not $havePkt -or $sl.Count -eq 0)) { Pass 'stress: lockdown at the end: filters in place, the probe is refused and nothing left the card' } else { Fail "stress: lockdown at the end: probe $($sl.Probe | ConvertTo-Json -Compress), packets $($sl.Count)" }
  $o = Ctl 'killswitch' 'off'
  $so = Capture
  Write-Host "stress, off at the end: probe $($so.Probe | ConvertTo-Json -Compress), packets seen: $($so.Count)"
  if ($so.Probe.Tcp -notlike 'refused*' -and (-not $havePkt -or $so.Count -gt 0)) { Pass "stress: off at the end: the probe leaves the machine ($($so.Count) packets captured)" } else { Fail "stress: off at the end: probe $($so.Probe | ConvertTo-Json -Compress), packets $($so.Count)" }
  if (@(Get-Content (Join-Path $state 'service.log') | Where-Object { $_ -match 'fatal error|panic|goroutine \d+ \[' }).Count -eq 0) { Pass 'stress: no fatal error or panic in service.log' } else { Fail 'stress: service.log holds a fatal error or panic' }

  if ($Msi -and $MsiUpgrade) {
    Step 'upgrade: a newer MSI over the installed one, with the sign-in, lockdown and a tunnel up'
    $o = Ctl 'killswitch' 'lockdown'
    if (-not (WaitPhase 'connected' 60)) { $o = Ctl 'connect'; [void](WaitPhase 'connected' 60) }
    $b = CtlState
    $nodeBefore = P $b 'node_id'; $acctBefore = P $b 'account'
    if ((P $b 'phase') -eq 'connected' -and (KsState) -eq 'armed/lockdown' -and $nodeBefore) { Pass "before the upgrade: $acctBefore signed in as $nodeBefore, the tunnel is up, lockdown is armed" } else { Fail "before the upgrade: phase $(P $b 'phase'), $(KsState)" }
    if ((OurFilters (WfpDump 'pre-upgrade')) -ge 8) { Pass 'before the upgrade: the platform holds the filters of lockdown' } else { Fail 'before the upgrade: no filters' }
    $pidBefore = SvcPid; $cmdBefore = SvcCommandLine
    $hashBefore = (Get-FileHash $appd -Algorithm SHA256).Hash
    $verBefore = (Get-ItemProperty 'HKLM:\SOFTWARE\NeroNet').Version
    if ((MsiRun @('/i', "`"$MsiUpgrade`"") 'upgrade') -ne 0) { Fail 'the upgrade did not install'; throw 'the upgrade failed' }
    $installedMsi = $MsiUpgrade
    $verAfter = (Get-ItemProperty 'HKLM:\SOFTWARE\NeroNet').Version
    if ($verAfter -ne $verBefore) { Pass "the installed version went from $verBefore to $verAfter" } else { Fail "the version is still $verAfter" }
    $hashAfter = (Get-FileHash $appd -Algorithm SHA256).Hash
    if ($hashAfter -ne $hashBefore) { Pass 'neronet-appd.exe was replaced by the new version (different SHA-256)' } else { Fail 'neronet-appd.exe is the old file' }
    $entries = @(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'NeroNet' })
    if ($entries.Count -eq 1) { Pass 'one NeroNet in Programs: the old version was replaced, not installed beside' } else { Fail "Programs lists NeroNet $($entries.Count) times" }
    if ((Get-Service NeroNetApp).Status -eq 'Running' -and (SvcPid) -ne $pidBefore) { Pass "the service runs again as a new process (pid $pidBefore, then $(SvcPid))" } else { Fail 'the service did not restart' }
    if ((SvcCommandLine) -eq $cmdBefore) { Pass 'the service is registered with the same command line (console address, name, owner) without the upgrade being given any property' } else { Fail "command line before: $cmdBefore`n  after: $(SvcCommandLine)" }
    $s = $null
    for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
    if ($s -and (P $s 'node_id') -eq $nodeBefore -and (P $s 'account') -eq $acctBefore -and (P $s 'phase') -ne 'signed_out') { Pass "the sign-in survived the upgrade: $(P $s 'account') is still $nodeBefore" } else { Fail "after the upgrade: $(Ctl 'state')" }
    if ((P $s 'kill_switch_mode') -eq 'lockdown') { Pass 'the kill switch mode survived: lockdown' } else { Fail "kill switch after the upgrade: $(KsState)" }
    if ((OurFilters (WfpDump 'post-upgrade')) -ge 8) { Pass 'the filters of lockdown are in the platform after the upgrade (they were never removed)' } else { Fail 'the filters are gone after the upgrade' }
    if (WaitPhase 'connected' 90) { Pass 'the tunnel came back by itself (no connect was asked for)' } else { Fail "the tunnel did not come back: $(Ctl 'state')" }
    $r = $null
    for ($i = 0; $i -lt 60; $i += 3) { $r = PeerEcho "${peerAddr}:$echoPort" 'after-upgrade'; if ($r.Ok) { break }; Start-Sleep -Seconds 3 }
    if ($r.Ok) { Pass "after the upgrade the peer is reachable through the tunnel: $($r.Out)" } else { Fail "after the upgrade: $($r.Out)"; Diag 'after upgrade' }
    $up = Probe
    if ($up.Tcp -like 'refused*') { Pass 'after the upgrade lockdown still refuses an ordinary process' } else { Fail "after the upgrade the probe was not refused: $($up.Tcp)" }
  }

  Step 'disconnect, stop and uninstall leave nothing behind'
  $o = Ctl 'disconnect'
  if (WaitPhase 'disconnected' 30) { Pass 'disconnected' } else { Fail "disconnect: $(Ctl 'state')" }
  Start-Sleep -Seconds 2
  if (Get-NetAdapter -Name nero0 -ErrorAction SilentlyContinue) { Fail 'the adapter nero0 is left after disconnect' } else { Pass 'no adapter after disconnect' }
  if (Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' }) { Fail 'an NRPT rule of ours is left after disconnect' } else { Pass 'no NRPT rule after disconnect' }

  if ($Msi -and $MsiUpgrade) {
    Step 'uninstall with KEEPSTATE=1 (the sign-in stays), install again, uninstall for good'
    $s = CtlState
    $nodeKept = P $s 'node_id'
    if (-not $nodeKept) { Fail 'no node id to keep' }
    # Lockdown is armed (the mode survived the upgrade, the tunnel is down by the person's own disconnect).
    if ((KsState) -like '*/lockdown') { Pass "before the uninstall: $(KsState)" } else { Fail "before the uninstall: $(KsState)" }
    if ((MsiRun @('/x', "`"$installedMsi`"", 'KEEPSTATE=1') 'uninstall-keepstate') -ne 0) { Fail 'the MSI did not uninstall with KEEPSTATE=1' }
    $keysKept = Test-Path (Join-Path $state 'keys')
    $leftover = @()
    if (Get-Service NeroNetApp -ErrorAction SilentlyContinue) { $leftover += 'service' }
    if (Test-Path $dest) { $leftover += 'files' }
    if (PipeUp) { $leftover += 'pipe' }
    if ((MachinePath) -split ';' | Where-Object { $_.TrimEnd('\') -eq $dest }) { $leftover += 'PATH entry' }
    if ((OurFilters (WfpDump 'keepstate')) -gt 0) { $leftover += 'WFP filters' }
    if (-not $leftover -and $keysKept) { Pass 'KEEPSTATE=1: service, files, pipe, PATH entry and filters are gone; the state directory (keys) is kept' } else { Fail "KEEPSTATE=1: left: $($leftover -join ', '); keys kept: $keysKept" }
    $up = Probe
    if ($up.Tcp -notlike 'refused*') { Pass 'KEEPSTATE=1: the uninstall removed lockdown, an ordinary process reaches out again' } else { Fail "after the uninstall the probe is still refused: $($up.Tcp)" }
    $serviceInstalled = $false

    # The same version again, given the console address again (the registry keeps nothing after an uninstall).
    if ((MsiRun @('/i', "`"$Msi`"", "CONTROLURL=$console", 'DEVICENAME=ci-runner') 'reinstall') -ne 0) { throw 'the MSI did not install again' }
    $installedMsi = $Msi
    $serviceInstalled = $true
    $s = $null
    for ($i = 0; $i -lt 30 -and -not $s; $i++) { $s = CtlState; if (-not $s) { Start-Sleep -Milliseconds 500 } }
    if ($s -and (P $s 'node_id') -eq $nodeKept -and (P $s 'phase') -ne 'signed_out') { Pass "the sign-in was kept across uninstall and install: still $nodeKept" } else { Fail "after the reinstall: $(Ctl 'state')" }
    if ((P $s 'kill_switch_mode') -eq 'lockdown' -and (OurFilters (WfpDump 'reinstalled')) -ge 8) { Pass 'the stored mode was applied at the first start: lockdown, filters in the platform' } else { Fail "after the reinstall: $(KsState)" }
    TailLog (Join-Path $state 'service.log') 15

    # And for good, from lockdown: the uninstall has to remove the filters and everything else, the state too.
    if ((MsiRun @('/x', "`"$installedMsi`"") 'uninstall') -ne 0) { Fail 'the MSI did not uninstall' }
    $serviceInstalled = $false
    NothingLeft 'uninstall'
    $up = Probe
    if ($up.Tcp -notlike 'refused*') { Pass 'after the uninstall an ordinary process reaches out (no lockdown is left)' } else { Fail "after the uninstall the probe is refused: $($up.Tcp)" }
  }
} catch {
  Write-Host "ERROR: $_"
  $script:failed = $true
} finally {
  Step 'cleanup'
  if ($serviceInstalled) {
    $appd = Join-Path $dest 'neronet-appd.exe'
    # Whatever happened above, the machine is not left shut off.
    try { Ctl 'killswitch' 'off' | Out-Null } catch { }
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
  try { [void](RunTimed (Join-Path (PgBin) 'pg_ctl.exe') @('-D', (Join-Path $work 'pgdata'), '-m', 'immediate', 'stop') 60) } catch { }
  if ($script:failed) {
    TailLog (Join-Path $work 'backend.out') 60
    TailLog (Join-Path $work 'backend.err') 60
    TailLog (Join-Path $work 'peer.out') 60
    TailLog (Join-Path $work 'peer.err') 60
  }
}
if ($script:failed) { exit 1 }
exit 0
