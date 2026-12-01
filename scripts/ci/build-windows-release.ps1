# Builds the NeroNet app MSI for one deployment, for the downloads workflow (ADR 0040, release packages
# addendum). Runs on a GitHub Actions windows runner.
#
#   build-windows-release.ps1 -Out <dir> [-Sign]
#
# The deployment comes from the environment, both public facts that stay out of git:
#   NERONET_CONTROL_URL      required: the console address baked in as the default of CONTROLURL
#   NERONET_CONTROL_CA_PEM   optional: the PEM text of the CA pinned for that console
# With -Sign the MSI is signed and verified by build-msi.ps1 (the windows-release environment's certificate:
# WINDOWS_PFX_BASE64, WINDOWS_PFX_PASSWORD, WINDOWS_CERT_SHA1, WINDOWS_TIMESTAMP_URL); without a certificate that
# fails and never falls back to an unsigned file. Without -Sign the file is checked to be unsigned, so that the
# manifest's "signed" flag cannot be wrong. Output: <dir>/NeroNet-App-<version>-x64.msi and <dir>/SHA256SUMS.
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [switch]$Sign
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repo

if (-not "$env:NERONET_CONTROL_URL".Trim()) {
  throw 'the repository variable NERONET_CONTROL_URL is not set: a download without a console address would ask the person to type it'
}
if (-not $env:WINTUN_URL -or -not $env:WINTUN_SHA256) { throw 'WINTUN_URL and WINTUN_SHA256 are not set' }

New-Item -ItemType Directory -Force bin, $Out | Out-Null
go build -trimpath -o bin/neronet-appd.exe ./cmd/neronet-appd
if ($LASTEXITCODE -ne 0) { throw 'go build neronet-appd failed' }
go build -trimpath -o bin/neronet-appctl.exe ./cmd/neronet-appctl
if ($LASTEXITCODE -ne 0) { throw 'go build neronet-appctl failed' }
Invoke-WebRequest -Uri $env:WINTUN_URL -OutFile "$env:RUNNER_TEMP/wintun.zip"
$got = (Get-FileHash "$env:RUNNER_TEMP/wintun.zip" -Algorithm SHA256).Hash.ToLower()
if ($got -ne $env:WINTUN_SHA256) { throw "wintun.zip digest $got does not match the pinned $env:WINTUN_SHA256" }
Expand-Archive "$env:RUNNER_TEMP/wintun.zip" -DestinationPath "$env:RUNNER_TEMP/wintun"
Copy-Item "$env:RUNNER_TEMP/wintun/wintun/bin/amd64/wintun.dll" bin/
& ./scripts/windows/install-wix.ps1
$ver = (Get-Content packaging/windows/version.txt -Raw).Trim()
$msiPath = Join-Path $Out "NeroNet-App-$ver-x64.msi"
if ($Sign) { & ./scripts/windows/build-msi.ps1 -Bin bin -Version $ver -Out $msiPath -Sign }
else { & ./scripts/windows/build-msi.ps1 -Bin bin -Version $ver -Out $msiPath }
$msi = Get-Item $msiPath
$status = (Get-AuthenticodeSignature $msi).Status
if ($Sign -and $status -ne 'Valid') { throw "the MSI was to be signed but its signature is $status" }
if (-not $Sign -and $status -ne 'NotSigned') { throw "the MSI was to be unsigned but its signature is $status" }
# sha256sum's format, so that `sha256sum -c SHA256SUMS` checks it on any system.
"$((Get-FileHash $msi -Algorithm SHA256).Hash.ToLower())  $($msi.Name)" | Set-Content -Path (Join-Path $Out 'SHA256SUMS') -Encoding ascii
Get-Content (Join-Path $Out 'SHA256SUMS')
Write-Host "MSI $($msi.Name): signature $status"
