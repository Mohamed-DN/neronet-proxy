# Builds the NeroNet app MSI from packaging/windows/neronet-app.wxs, and signs it when asked to.
#
#   build-msi.ps1 -Bin <dir with neronet-appd.exe, neronet-appctl.exe, wintun.dll> -Out <file.msi> [-Version x.y.z] [-Sign]
#
# Unsigned by default. -Sign signs with the certificate the environment provides and then verifies the signature,
# and fails if the certificate is not provided (it never falls back to an unsigned file):
#   WINDOWS_PFX_BASE64    the PFX file, base64 (a secret of the GitHub environment windows-release)
#   WINDOWS_PFX_PASSWORD  its password (a secret)
#   WINDOWS_CERT_SHA1     the thumbprint the signature must carry (a variable of the environment)
#   WINDOWS_TIMESTAMP_URL RFC 3161 timestamp server (optional, default below)
# wix.exe must be on the PATH (scripts/windows/install-wix.ps1 on a runner).
param(
  [Parameter(Mandatory = $true)][string]$Bin,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Version = '',
  [switch]$Sign
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$wxs = Join-Path $repo 'packaging\windows\neronet-app.wxs'
if (-not $Version) { $Version = (Get-Content (Join-Path $repo 'packaging\windows\version.txt') -Raw).Trim() }
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "the version must be x.y.z, got '$Version'" }
$Bin = (Resolve-Path $Bin).Path
foreach ($f in 'neronet-appd.exe', 'neronet-appctl.exe', 'wintun.dll') {
  if (-not (Test-Path (Join-Path $Bin $f))) { throw "$f is not in $Bin" }
}
New-Item -ItemType Directory -Force (Split-Path -Parent ([System.IO.Path]::GetFullPath($Out))) | Out-Null
$Out = [System.IO.Path]::GetFullPath($Out)
Remove-Item $Out -ErrorAction SilentlyContinue

& wix build -arch x64 -d "Bin=$Bin" -d "Version=$Version" -pdbtype none -o $Out $wxs
if ($LASTEXITCODE -ne 0) { throw "wix build failed ($LASTEXITCODE)" }
Write-Host "built $Out ($((Get-Item $Out).Length) bytes), version $Version, unsigned"

if (-not $Sign) { return }

if (-not $env:WINDOWS_PFX_BASE64 -or -not $env:WINDOWS_PFX_PASSWORD -or -not $env:WINDOWS_CERT_SHA1) {
  throw 'signing was asked for but the certificate is not provided (WINDOWS_PFX_BASE64, WINDOWS_PFX_PASSWORD, WINDOWS_CERT_SHA1): the windows-release environment is not configured'
}
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
  Sort-Object { [version]($_.Directory.Parent.Name) } | Select-Object -Last 1
if (-not $signtool) { throw 'signtool.exe is not on this runner (Windows SDK)' }
$ts = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
$pfx = Join-Path $env:RUNNER_TEMP 'signing.pfx'
try {
  [System.IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_PFX_BASE64))
  & $signtool.FullName sign /f $pfx /p $env:WINDOWS_PFX_PASSWORD /fd sha256 /tr $ts /td sha256 /d 'NeroNet' $Out
  if ($LASTEXITCODE -ne 0) { throw "signtool sign failed ($LASTEXITCODE)" }
} finally {
  Remove-Item $pfx -Force -ErrorAction SilentlyContinue
}
# The signature has to verify against the machine's trust (-pa: the default authentication policy), carry a
# timestamp, and be made by the certificate that was announced.
& $signtool.FullName verify /pa /tw /v $Out
if ($LASTEXITCODE -ne 0) { throw "signtool verify failed ($LASTEXITCODE)" }
$sig = Get-AuthenticodeSignature $Out
$want = ($env:WINDOWS_CERT_SHA1 -replace '[: ]', '').ToUpper()
if ($sig.Status -ne 'Valid') { throw "the signature status is $($sig.Status)" }
if ($sig.SignerCertificate.Thumbprint.ToUpper() -ne $want) { throw "signed by $($sig.SignerCertificate.Thumbprint), expected $want" }
if (-not $sig.TimeStamperCertificate) { throw 'the signature has no timestamp' }
Write-Host "signed and verified: $($sig.SignerCertificate.Subject), thumbprint $want, timestamped by $($sig.TimeStamperCertificate.Subject)"
