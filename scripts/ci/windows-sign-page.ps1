# neronet-sign as a person opens it: with a double click, so without a console to inherit. The page answers, no window stays,
# a second double click adds no second program, and the page ends it.
$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:RUNNER_TEMP 'neronet-sign.exe'
go build -o $exe ./cmd/neronet-sign
if ($LASTEXITCODE -ne 0) { exit 1 }
$page = 'http://127.0.0.1:7643'
$ours = @{ 'X-NeroNet-Sign' = '1' }

function Open-Program {
  # Explorer starts a program through the shell, which is what ShellExecute does.
  Start-Process -FilePath $exe -WorkingDirectory $env:RUNNER_TEMP
}
function Wait-For([string]$What, [scriptblock]$Is) {
  foreach ($i in 1..60) { if (& $Is) { return }; Start-Sleep -Milliseconds 500 }
  throw "waited 30 s: $What"
}
function Running { @(Get-Process neronet-sign -ErrorAction SilentlyContinue) }

Open-Program
Wait-For 'the page' { try { (Invoke-WebRequest "$page/" -TimeoutSec 2).StatusCode -eq 200 } catch { $false } }
Wait-For 'no window' { (Running).Count -eq 1 -and (Running)[0].MainWindowHandle -eq 0 }
$first = (Running)[0].Id

# The folder of the key is for this person, Windows and the administrators, whatever the folders above it allow.
$rights = @((Get-Acl (Join-Path $env:APPDATA 'NeroNet\signing')).Access)
$rights | Format-Table IdentityReference, FileSystemRights, IsInherited | Out-String | Write-Host
if ($rights.Count -ne 3 -or @($rights | Where-Object IsInherited).Count -ne 0) { throw 'others can read the folder of the key' }

Open-Program
Start-Sleep -Seconds 3
Wait-For 'the second one to leave' { (Running).Count -eq 1 }
if ((Running)[0].Id -ne $first) { throw 'the second start replaced the first' }

Invoke-RestMethod "$page/api/close" -Method Post -Headers $ours | Out-Null
Wait-For 'the end' { (Running).Count -eq 0 }

# From a terminal it is a command like any other: it writes, and its exit code arrives.
& $exe verify -manifest no-such-file.json $exe
if ($LASTEXITCODE -eq 0) { throw 'a command that fails says that it went well' }
Write-Host 'neronet-sign opens, stays one, and closes'
# The command above failed as it has to, and the step would end with its exit code.
exit 0
