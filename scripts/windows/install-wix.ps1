# Installs the WiX Toolset command line (v5.0.2) on a disposable Windows runner and puts wix.exe on the PATH.
#
# The installer is the official release asset of github.com/wixtoolset/wix, and the download is checked against
# a pinned SHA-256 before it is run: the digest is the one the release's own wix-cli-x64.metadata.json states
# (097383B2...E8D0), and the one measured on the downloaded file when it was pinned. Nothing of WiX is committed.
# Not for a developer's computer: it runs an MSI.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$version = '5.0.2'
$url = "https://github.com/wixtoolset/wix/releases/download/v$version/wix-cli-x64.msi"
$sha256 = '097383b2773bdd3d76a6a2cd3f4de6357bae59172e1b6fa5ad87ce062074e8d0'

$dir = Join-Path $env:RUNNER_TEMP 'wix-download'
New-Item -ItemType Directory -Force $dir | Out-Null
$msi = Join-Path $dir 'wix-cli-x64.msi'
Invoke-WebRequest -Uri $url -OutFile $msi
$got = (Get-FileHash $msi -Algorithm SHA256).Hash.ToLower()
if ($got -ne $sha256) { throw "wix-cli-x64.msi digest $got does not match the pinned $sha256" }
$p = Start-Process msiexec.exe -ArgumentList '/i', "`"$msi`"", '/qn', '/l*v', "`"$dir\wix-install.log`"" -Wait -PassThru
if ($p.ExitCode -ne 0) { Get-Content "$dir\wix-install.log" -Tail 40; throw "the WiX installer exited with $($p.ExitCode)" }
$wix = Get-ChildItem 'C:\Program Files\WiX Toolset*\bin\wix.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $wix) { throw 'wix.exe is not where the installer puts it' }
if ($env:GITHUB_PATH) { Add-Content -Path $env:GITHUB_PATH -Value $wix.DirectoryName }
$env:PATH = "$($wix.DirectoryName);$env:PATH"
& $wix.FullName --version
