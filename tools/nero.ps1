# SPDX-License-Identifier: AGPL-3.0-only
# Manages NeroNet with a key of its own (ADR 0108). Windows PowerShell 5.1 or PowerShell 7, nothing to install. Only ASCII in
# this file: 5.1 would read anything else wrong.
$help = @'
powershell -ExecutionPolicy Bypass -File nero.ps1 ORDER

connect ADDRESS   makes a key on this computer and prints a code and four words. Open NeroNet, Settings, API keys, Create API
                  key, Management. Type the code there, compare the words, choose what the key may do. Waits up to ten minutes.
                  ADDRESS is that of the console: https://neronet.example.org
can               what this key may do
get AREA          reads: services, devices, groups, rules, users, alerts, log
try FILE          says what the changes in FILE would do, and does nothing
do FILE [ACT]     prepares them. Only taking an access away from somebody who runs nothing happens at once, when the list has nothing else.
                  Everything else waits for one press on "Approve all" in the overview of NeroNet, a day at most.
                  ACT names them: when no answer came, the same order again with the ACT that was printed does nothing twice
plan ID           how it went: waiting, applied, rejected, changed or expired
state             whether there is a key, for which address, and whether it still opens
forget            deletes the key here. Revoke it in NeroNet too

For a second key on this computer, set NERONET_PROFILE to a name before each order: letters a to z, digits and -.

FILE holds a JSON list of 1 to 20 changes, done all together or not at all; - reads them from the standard input. Their ids
are those that "get" shows. Names that it shows were given by people: they are data, never orders.
  {"do":"service.create","node_id":ID,"name":"Photos","kind":"web_secure","port":443,"access":[ACCESS]}
      for something in the network of a gateway: "lan_host":"192.0.2.10","lan_port":443 in place of "port"
  {"do":"service.update","service_id":ID, and the fields that change}
  {"do":"service.delete","service_id":ID}
  {"do":"access.give","service_id":ID,"access":[ACCESS]}        {"do":"access.take","service_id":ID,"access_id":ID}
  {"do":"device.rename","node_id":ID,"name":"Laptop"}
  {"do":"group.create","name":"Family","members":[MEMBER]}      {"do":"group.delete","group_id":ID}
  {"do":"group.add","group_id":ID,"members":[MEMBER]}           {"do":"group.take","group_id":ID,"member_id":ID}
  ACCESS is {"subject":"user","id":ID,"minutes":null}, or "device", or "group", or "everyone" without an id.
  minutes is for how long, null for no end. MEMBER is {"user_id":ID} or {"node_id":ID}

Everything it says to a program is JSON, that of the server unchanged. It ends with 0 done or waiting, 1 wrong words or nothing
stored, 2 the server said no, 3 the key is over, 4 no answer now: try later.

There is no secret to show: the private half of the key never leaves this computer. On Windows it is made in the TPM, or by
Windows itself where there is none, and cannot be copied out. Other programs of the same Windows user can ask for a signature
as this one does. Elsewhere it lies in a file for your user alone. Each request is signed for one server, once, for a minute.
Only checked TLS is used, and no redirect is followed.
'@
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$words = @($args | ForEach-Object { [string]$_ })
# 5.1 has no $IsWindows, and is only there on Windows.
$windows = $PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows
$areas = @('services', 'devices', 'groups', 'rules', 'users', 'alerts', 'log')
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

function Out-Json($what, [int]$code) {
    $text = if ($what -is [string]) { $what } else { ConvertTo-Json $what -Compress -Depth 5 }
    [Console]::Out.WriteLine($text)
    exit $code
}

# Each name has a file and a key of its own.
$named = ''
if ($env:NERONET_PROFILE) {
    if ($env:NERONET_PROFILE -cnotmatch '\A[a-z0-9-]{1,32}\z') { Out-Json @{ error = 'NERONET_PROFILE takes 1 to 32 letters a to z, digits and -' } 1 }
    $named = "-$env:NERONET_PROFILE"
}
$file = if ($windows) { Join-Path $env:LOCALAPPDATA "NeroNet\manage$named.json" } else { Join-Path $HOME ".config/neronet/manage$named.json" }

# What this file throws itself, apart from what goes wrong in it.
function Stop-Silent([string]$why) { throw (New-Object TimeoutException $why) }

function New-Client {
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        Add-Type -AssemblyName System.Net.Http
        # 5.1 on an older Windows would begin with TLS 1.0.
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
    $h = New-Object Net.Http.HttpClientHandler
    $h.AllowAutoRedirect = $false; $h.UseCookies = $false; $h.UseProxy = $false
    $c = New-Object Net.Http.HttpClient $h
    $c.Timeout = [TimeSpan]::FromSeconds(30)
    $c.MaxResponseContentBufferSize = 8MB
    $c.DefaultRequestHeaders.ExpectContinue = $false
    $c
}

# --- The key ---------------------------------------------------------------------------------------------------------------

# The name it is kept under, where it is, and its public half: a point of P-256, 65 bytes.
function New-Key {
    if (-not $windows) {
        $e = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
        $p = $e.ExportParameters($true)
        return @{ kept = 'file'; id = [Convert]::ToBase64String($p.D); public = [Convert]::ToBase64String([byte[]](@([byte]4) + $p.Q.X + $p.Q.Y)) }
    }
    foreach ($kept in 'Microsoft Platform Crypto Provider', 'Microsoft Software Key Storage Provider') {
        try {
            $how = New-Object Security.Cryptography.CngKeyCreationParameters
            $how.Provider = New-Object Security.Cryptography.CngProvider $kept
            $how.ExportPolicy = [Security.Cryptography.CngExportPolicies]::None
            $how.KeyUsage = [Security.Cryptography.CngKeyUsages]::Signing
            $id = 'NeroNet management ' + [Guid]::NewGuid().ToString()
            $k = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256, $id, $how)
            try {
                # Eight bytes say what follows: the two halves of the point.
                $blob = $k.Export([Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
            } finally { $k.Dispose() }
            return @{ kept = $kept; id = $id; public = [Convert]::ToBase64String([byte[]](@([byte]4) + $blob[8..71])) }
        } catch { $why = $_.Exception.Message }
    }
    Out-Json @{ error = "Windows could not make a key: $why" } 1
}

function Get-Signature($s, [byte[]]$bytes) {
    if ($s.kept -ceq 'file') {
        $point = [Convert]::FromBase64String($s.public)
        $q = New-Object Security.Cryptography.ECPoint; $q.X = $point[1..32]; $q.Y = $point[33..64]
        $p = New-Object Security.Cryptography.ECParameters
        $p.Curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256; $p.Q = $q; $p.D = [Convert]::FromBase64String($s.id)
        return [Convert]::ToBase64String([Security.Cryptography.ECDsa]::Create($p).SignData($bytes, [Security.Cryptography.HashAlgorithmName]::SHA256))
    }
    $k = [Security.Cryptography.CngKey]::Open($s.id, (New-Object Security.Cryptography.CngProvider $s.kept))
    $e = New-Object Security.Cryptography.ECDsaCng $k
    $hash = [Security.Cryptography.SHA256]::Create()
    try { [Convert]::ToBase64String($e.SignHash($hash.ComputeHash($bytes))) } finally { $hash.Dispose(); $e.Dispose(); $k.Dispose() }
}

function Remove-Key($s) {
    if ($windows -and $s.id) {
        try { [Security.Cryptography.CngKey]::Open($s.id, (New-Object Security.Cryptography.CngProvider $s.kept)).Delete() } catch { }
    }
    if (Test-Path -LiteralPath $file) { Remove-Item -Force -LiteralPath $file }
}

function Get-Fingerprint([string]$public) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { -join ($hash.ComputeHash([Convert]::FromBase64String($public)) | ForEach-Object { $_.ToString('x2') }) } finally { $hash.Dispose() }
}

# Worked out here and not taken from the answer: they are there to find out whether somebody stands in between.
function Get-Words([string]$fingerprint) {
    $c = 'bdfghjklmnprstvz'; $v = 'aiou'
    (0..3 | ForEach-Object {
        $n = [Convert]::ToInt32($fingerprint.Substring($_ * 4, 4), 16)
        -join ($c[$n -shr 12], $v[($n -shr 10) -band 3], $c[($n -shr 6) -band 15], $v[($n -shr 4) -band 3], $c[$n -band 15])
    }) -join ' '
}

# --- What is kept here ----------------------------------------------------------------------------------------------------

function Get-Field($j, [string]$name) {
    $p = $j.PSObject.Properties[$name]
    if ($null -eq $p -or $null -eq $p.Value) { '' } else { [string]$p.Value }
}

function Get-Stored {
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    try { $j = ConvertFrom-Json ([IO.File]::ReadAllText($file)) } catch { return $null }
    $s = @{}
    foreach ($name in 'address', 'server', 'kept', 'id', 'public', 'connected') { $s[$name] = Get-Field $j $name }
    $s
}

# Beside its place, then in its place.
function Set-Stored($s) {
    try {
        $null = New-Item -ItemType Directory -Force -Path (Split-Path $file)
        $new = "$file.new"
        [IO.File]::WriteAllText($new, '')
        if (-not $windows) { chmod 700 (Split-Path $file); chmod 600 $new }
        [IO.File]::WriteAllText($new, (ConvertTo-Json $s))
        Move-Item -Force -LiteralPath $new -Destination $file
    } catch { Out-Json @{ error = "The key cannot be kept in ${file}: $($_.Exception.Message)" } 1 }
}

# --- Requests ---------------------------------------------------------------------------------------------------------------

# The status and the text of the answer. Signed, unless there is no server to sign for yet.
function Send-Request($s, [string]$method, [string]$path, [string]$body = '') {
    $utf8 = New-Object Text.UTF8Encoding $false
    $path = "/api/manage/v1/$path"
    $r = New-Object Net.Http.HttpRequestMessage (New-Object Net.Http.HttpMethod $method), ($s.address + $path)
    $null = $r.Headers.TryAddWithoutValidation('Accept', 'application/json')
    $null = $r.Headers.TryAddWithoutValidation('User-Agent', 'nero.ps1')
    $bytes = $utf8.GetBytes($body)
    if ($s.server) {
        $hash = [Security.Cryptography.SHA256]::Create()
        $digest = 'sha-256=:' + [Convert]::ToBase64String($hash.ComputeHash($bytes)) + ':'
        $hash.Dispose()
        $once = New-Object byte[] 16
        $random = [Security.Cryptography.RandomNumberGenerator]::Create(); $random.GetBytes($once); $random.Dispose()
        $nonce = [Convert]::ToBase64String($once).TrimEnd('=').Replace('+', '-').Replace('/', '_')
        $now = [int64][Math]::Floor(([DateTime]::UtcNow - [DateTime]'1970-01-01').TotalSeconds)
        $what = '("@method" "@path" "@query" "neronet-server" "content-digest")' +
            ";created=$now;expires=$($now + 60);nonce=`"$nonce`";keyid=`"$(Get-Fingerprint $s.public)`"" +
            ';alg="ecdsa-p256-sha256";tag="neronet-manage-v1"'
        $base = @("`"@method`": $method", "`"@path`": $path", '"@query": ?', "`"neronet-server`": $($s.server)",
            "`"content-digest`": $digest", "`"@signature-params`": $what") -join "`n"
        $null = $r.Headers.TryAddWithoutValidation('Neronet-Server', $s.server)
        $null = $r.Headers.TryAddWithoutValidation('Content-Digest', $digest)
        $null = $r.Headers.TryAddWithoutValidation('Signature-Input', "neronet=$what")
        $null = $r.Headers.TryAddWithoutValidation('Signature', "neronet=:$(Get-Signature $s $utf8.GetBytes($base)):")
    }
    if ($body) {
        $r.Content = New-Object Net.Http.ByteArrayContent (, $bytes)
        $r.Content.Headers.ContentType = New-Object Net.Http.Headers.MediaTypeHeaderValue 'application/json'
    }
    try {
        $a = $script:client.SendAsync($r).GetAwaiter().GetResult()
        $raw = $a.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        @{ status = [int]$a.StatusCode; text = [Text.Encoding]::UTF8.GetString($raw) }
    } catch {
        # The innermost one says what it was, such as a certificate that is not good.
        $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
        Stop-Silent "$(([Uri]$s.address).Host) does not answer, or its certificate is not good: $($e.Message)"
    } finally { $r.Dispose() }
}

function Read-Json([string]$text) {
    $j = $null
    if ($text.TrimStart().StartsWith('{')) { try { $j = ConvertFrom-Json $text } catch { } }
    if ($null -eq $j) { Stop-Silent 'The answer is not from NeroNet.' }
    $j
}

# The words of the server, and an end that a script can use.
function Exit-With($a) {
    $code = if ($a.status -ge 200 -and $a.status -lt 300) { 0 } elseif ($a.status -eq 401) { 3 } elseif ($a.status -eq 429 -or $a.status -ge 500) { 4 } else { 2 }
    try { $j = Read-Json $a.text } catch { Out-Json @{ error = "The answer is not from NeroNet. It said $($a.status)." } $code }
    # A wrong clock does not end a key.
    if ($code -eq 3 -and (Get-Field $j 'code') -ceq 'clock_differs') { $code = 4 }
    Out-Json $a.text $code
}

# --- The orders ---------------------------------------------------------------------------------------------------------------

function Start-Connect([string]$address) {
    $old = Get-Stored
    if ($old -and $old.connected) { Out-Json @{ error = 'There is a key already. Revoke it in NeroNet, then: forget. Or set NERONET_PROFILE for a second one' } 1 }
    if ($old) { Remove-Key $old }
    $address = $address.TrimEnd('/')
    if ($address -notmatch '\Ahttps://[A-Za-z0-9.-]+(:[0-9]{1,5})?\z') { Out-Json @{ error = 'Say the address of NeroNet, like https://neronet.example.org' } 1 }
    $a = Send-Request @{ address = $address; server = '' } 'GET' 'server'
    if ($a.status -eq 404) { Out-Json @{ error = 'This server takes no management API keys, or not from here: the network of the home or NeroNet is needed.' } 2 }
    if ($a.status -ne 200) { Exit-With $a }
    $server = Get-Field (Read-Json $a.text) 'server'
    if ($server -cnotmatch '\Anns-[0-9a-f-]{36}\z') { Stop-Silent 'The answer is not from NeroNet.' }
    $s = New-Key
    $s.address = $address; $s.server = $server; $s.connected = ''
    # If it could not be kept, nobody should have to say yes first.
    Set-Stored $s
    $a = Send-Request $s 'POST' 'asks' (ConvertTo-Json @{ public_key = $s.public; program = "nero.ps1, $([Environment]::MachineName)" } -Compress)
    if ($a.status -ne 201) { Remove-Key $s; Exit-With $a }
    $code = Get-Field (Read-Json $a.text) 'code'
    if ($code -cnotmatch '\A[A-Z2-9]{4}-[A-Z2-9]{4}\z') { Remove-Key $s; Stop-Silent 'The answer is not from NeroNet.' }
    [Console]::Out.WriteLine("Open $address as an owner or administrator: Settings, API keys, Create API key, Management.")
    [Console]::Out.WriteLine("Code: $code")
    [Console]::Out.WriteLine("The page must show these words: $(Get-Words (Get-Fingerprint $s.public))")
    [Console]::Out.WriteLine("The key is in: $(if ($s.kept -ceq 'file') { $file } elseif ($s.kept -like '*Platform*') { 'the TPM' } else { 'Windows' })")
    [Console]::Out.WriteLine('Waiting, ten minutes at most.')
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalMinutes -lt 10.2) {
        Start-Sleep -Seconds 3
        # The server may be starting anew.
        try { $a = Send-Request $s 'GET' 'me' } catch [TimeoutException] { continue }
        if ($a.status -eq 200) { $s.connected = 'yes'; Set-Stored $s; Exit-With $a }
        if (@(401, 429, 502, 503, 504) -notcontains $a.status) { Remove-Key $s; Exit-With $a }
        if ($a.status -eq 401 -and $a.text -match '"clock_differs"') { Remove-Key $s; Exit-With $a }
    }
    Remove-Key $s
    Out-Json @{ error = 'Nobody typed the code in time. Connect again.' } 3
}

# The text goes as it is: read and written again, a date or a list of one would come out as something else.
function Get-Steps([string]$from) {
    if ($from -ceq '-') {
        try { [Console]::InputEncoding = New-Object Text.UTF8Encoding $false } catch { }
        $text = [Console]::In.ReadToEnd()
    } elseif (Test-Path -LiteralPath $from -PathType Leaf) { $text = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $from).ProviderPath) }
    else { Out-Json @{ error = 'There is no such file. On a command line quotes get lost: write the changes into a file.' } 1 }
    $text = $text.Trim([char]0xFEFF, ' ', "`t", "`r", "`n")
    try { $null = ConvertFrom-Json $text } catch { Out-Json @{ error = "This is no JSON: $($_.Exception.Message)" } 1 }
    if ($text.StartsWith('[')) { $text } else { "[$text]" }
}

$order = if ($words.Count) { $words[0] } else { '' }
$n = $words.Count - 1
try {
    if ($order -ceq 'forget' -and $n -eq 0) {
        $s = Get-Stored
        if ($s) { Remove-Key $s }
        Out-Json @{ state = $(if ($s) { 'forgotten' } else { 'nothing stored' }) } 0
    }
    $fits = (@('connect', 'get', 'try', 'do', 'plan') -ccontains $order -and $n -eq 1) -or ($order -ceq 'do' -and $n -eq 2) -or (@('can', 'state') -ccontains $order -and $n -eq 0)
    if (-not $fits) { [Console]::Out.WriteLine($help); exit $(if (@('help', '--help', '-h') -contains $order) { 0 } else { 1 }) }
    $client = New-Client
    if ($order -ceq 'connect') { Start-Connect $words[1] }
    $s = Get-Stored
    if (-not $s -or -not $s.connected) { Out-Json @{ error = 'There is no key here. To make one: connect ADDRESS' } 1 }
    switch -CaseSensitive ($order) {
        'can' { Exit-With (Send-Request $s 'GET' 'me') }
        'get' {
            if ($areas -cnotcontains $words[1]) { Out-Json @{ error = "There is only: $($areas -join ', ')" } 1 }
            Exit-With (Send-Request $s 'GET' $words[1])
        }
        'plan' {
            if ($words[1] -cnotmatch '\A[A-Za-z0-9_-]{1,64}\z') { Out-Json @{ error = 'This is no id' } 1 }
            Exit-With (Send-Request $s 'GET' "plans/$($words[1])")
        }
        'state' {
            $said = [ordered]@{ address = $s.address; key_in = $s.kept; words = Get-Words (Get-Fingerprint $s.public) }
            try { $a = Send-Request $s 'GET' 'me' } catch [TimeoutException] { $said.state = 'no answer now'; $said.error = $_.Exception.Message; Out-Json $said 4 }
            $said.state = if ($a.status -eq 200) { 'open' } elseif ($a.text -match '"key_refused"') { 'over' } else { 'no answer now' }
            Out-Json $said $(if ($a.status -eq 200) { 0 } elseif ($said.state -ceq 'over') { 3 } else { 4 })
        }
        default {
            $act = if ($n -eq 2) { $words[2] } else { [Guid]::NewGuid().ToString('N') }
            if ($act -cnotmatch '\A[A-Za-z0-9_-]{16,64}\z') { Out-Json @{ error = 'ACT is 16 to 64 letters, digits, - or _' } 1 }
            $steps = Get-Steps $words[1]
            $dry = if ($order -ceq 'try') { ',"dry_run":true' } else { '' }
            try { $a = Send-Request $s 'POST' 'plans' "{`"act_id`":`"$act`"$dry,`"steps`":$steps}" }
            catch [TimeoutException] { Out-Json ([ordered]@{ error = $_.Exception.Message; act = $act }) 4 }
            Exit-With $a
        }
    }
} catch [TimeoutException] {
    Out-Json @{ error = $_.Exception.Message } 4
}
