#!/bin/sh
# Usage: build-neronet-app-package.sh [--out DIR] [--arches "amd64 arm64"] [--versions "V1 V2"]
#
# Builds the neronet-app Debian package (ADR 0040: the service neronet-appd and its command line
# neronet-appctl) for amd64 and arm64:
#
#   <out>/pkg/neronet-app_<version>_<arch>.deb
#   <out>/pkg/SHA256SUMS
#
# This is the one code path for the package: the release build and scripts/dev/test-neronet-app-deb.sh
# (which asks for fake versions and one architecture) both run it. The binaries are built static in the
# golang container, the package in debian:13-slim with dpkg-deb, so the container decides owners and modes.
# The version is "git describe" made valid for dpkg, as for the gateway package, unless --versions is given.
# The default output directory is dist/app-deb (gitignored).
#
# Deployment values (ADR 0040, release packages addendum). Both are public facts of one deployment and stay
# out of git; with neither set the package is exactly the generic one:
#   NERONET_CONTROL_URL      https://host[:port] of the console the app signs in to
#   NERONET_CONTROL_CA_PEM   (optional) the PEM text of the only CA trusted for that console
#   NERONET_CONTROL_CA_FILE  (optional) the same, as a file; used when the PEM text is empty
# When set, the package carries /etc/neronet-app/deployment.env (and console-ca.pem) as conffiles; the unit
# reads deployment.env before appd.env, so a line in appd.env overrides it.
#
# Needs Podman or Docker (NERONET_ENGINE), git and sha256sum. It waits while another container is running.
# The packaging step runs this same script inside debian:13-slim with --package.
set -eu

SELF=$(cd "$(dirname "$0")" && pwd)
ARCHES="amd64 arm64"
VERSIONS=""
OUTDIR=""
PACKAGE=0

usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case $1 in
    --out) [ $# -ge 2 ] || { echo "error: --out needs a value" >&2; exit 1; }; OUTDIR=$2; shift 2 ;;
    --arches) [ $# -ge 2 ] || { echo "error: --arches needs a value" >&2; exit 1; }; ARCHES=$2; shift 2 ;;
    --versions) [ $# -ge 2 ] || { echo "error: --versions needs a value" >&2; exit 1; }; VERSIONS=$2; shift 2 ;;
    --package) PACKAGE=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "error: unknown argument $1" >&2; exit 1 ;;
  esac
done

GOIMG=docker.io/library/golang:1.26.11
DEBIMG=docker.io/library/debian:13-slim
URL_RE='^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'

# ---------------------------------------------------------------------------------------------
# Inside debian:13-slim: packages what is staged under /out/stage/<arch>/ into /out/pkg.
# ---------------------------------------------------------------------------------------------

make_deb() {
  V=$1
  arch=$2
  ROOT=/src
  P=/tmp/pkg/neronet-app_${V}_${arch}
  rm -rf "$P"
  mkdir -p "$P/DEBIAN" "$P/usr/sbin" "$P/usr/bin" "$P/usr/lib/systemd/system" "$P/etc/neronet-app" "$P/usr/share/doc/neronet-app"
  install -m 0755 "/out/stage/$arch/neronet-appd" "$P/usr/sbin/neronet-appd"
  install -m 0755 "/out/stage/$arch/neronet-appctl" "$P/usr/bin/neronet-appctl"
  install -m 0644 "$ROOT/packaging/linux-app/neronet-app.service" "$P/usr/lib/systemd/system/neronet-app.service"
  install -m 0644 "$ROOT/packaging/linux-app/appd.env" "$P/etc/neronet-app/appd.env"
  install -m 0644 "$ROOT/packaging/linux-app/README.md" "$P/usr/share/doc/neronet-app/README.md"
  echo /etc/neronet-app/appd.env > "$P/DEBIAN/conffiles"
  if [ -n "${NERONET_CONTROL_URL:-}" ]; then
    {
      echo "# The console of this deployment, written when the package was built. Not secret. To use another"
      echo "# console, set NERONET_APP_CONTROL_URL (and NERONET_APP_CONTROL_CA, empty for the system roots) in"
      echo "# appd.env: that file is read after this one."
      echo "NERONET_APP_CONTROL_URL=$NERONET_CONTROL_URL"
      if [ -s /out/stage/console-ca.pem ]; then echo "NERONET_APP_CONTROL_CA=/etc/neronet-app/console-ca.pem"; fi
    } > "$P/etc/neronet-app/deployment.env"
    chmod 0644 "$P/etc/neronet-app/deployment.env"
    echo /etc/neronet-app/deployment.env >> "$P/DEBIAN/conffiles"
    if [ -s /out/stage/console-ca.pem ]; then
      install -m 0644 /out/stage/console-ca.pem "$P/etc/neronet-app/console-ca.pem"
      echo /etc/neronet-app/console-ca.pem >> "$P/DEBIAN/conffiles"
    fi
  fi
  cat > "$P/usr/share/doc/neronet-app/copyright" <<'EOF'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: neronet-app

Files: *
Copyright: not named in the repository; see the LICENSE file (AGPL-3.0)
License: AGPL-3
 On Debian systems, the complete text of the GNU Affero General Public
 License version 3 can be found in /usr/share/common-licenses/AGPL-3.
EOF
  printf 'neronet-app (%s) unstable; urgency=medium\n\n  * The NeroNet app service and command line.\n\n -- NeroNet <noreply@example.invalid>  %s\n' "$V" "$(date -R -u)" | gzip -9n > "$P/usr/share/doc/neronet-app/changelog.gz"
  cat > "$P/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
# Only reload unit files; the service is never started or enabled by the package.
if [ "$1" = configure ] && [ -d /run/systemd/system ]; then
	systemctl daemon-reload || true
fi
exit 0
EOF
  cat > "$P/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
case "$1" in
remove | purge | deconfigure)
	if [ -d /run/systemd/system ]; then
		systemctl stop neronet-app.service || true
	fi
	# What the service may have left in the system: a lockdown must not outlive the service that could lift
	# it, and the resolver entry points at an address that goes away with the tunnel.
	if command -v nft > /dev/null 2>&1; then nft delete table inet neronet-app > /dev/null 2>&1 || true; fi
	if command -v resolvconf > /dev/null 2>&1; then resolvconf -d lo.neronet > /dev/null 2>&1 || true; fi
	;;
esac
exit 0
EOF
  cat > "$P/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
case "$1" in
purge)
	rm -rf /var/lib/neronet-app
	rmdir /etc/neronet-app 2> /dev/null || true
	;;
esac
if [ -d /run/systemd/system ]; then
	systemctl daemon-reload || true
fi
exit 0
EOF
  chmod 0755 "$P/DEBIAN/postinst" "$P/DEBIAN/prerm" "$P/DEBIAN/postrm"
  size=$(du -sk --exclude=DEBIAN "$P" | cut -f1)
  cat > "$P/DEBIAN/control" <<EOF
Package: neronet-app
Version: $V
Architecture: $arch
Maintainer: NeroNet <noreply@example.invalid>
Section: net
Priority: optional
Installed-Size: $size
Depends: iproute2, nftables
Recommends: systemd-resolved | openresolv | resolvconf
Description: NeroNet app: the whole-computer tunnel service and its command line
 neronet-appd signs in to a NeroNet console by code, joins the mesh as this
 computer, and carries the whole computer through a kernel tunnel interface,
 with mesh names, a kill switch and a local control socket. neronet-appctl
 drives it. The package never starts the service and replaces no file of
 another package.
EOF
  # The Go binaries are static on purpose (CGO_ENABLED=0): they need no libc on the target.
  find "$P" -type d -exec chmod 0755 {} +
  mkdir -p /out/pkg
  dpkg-deb --root-owner-group --build "$P" "/out/pkg/neronet-app_${V}_${arch}.deb" > /dev/null
  printf 'built neronet-app_%s_%s.deb\n' "$V" "$arch"
}

if [ "$PACKAGE" = 1 ]; then
  [ -n "$VERSIONS" ] || { echo "FAIL: --package needs --versions" >&2; exit 1; }
  for v in $VERSIONS; do
    for arch in $ARCHES; do
      [ -s "/out/stage/$arch/neronet-appd" ] && [ -s "/out/stage/$arch/neronet-appctl" ] || { echo "FAIL: no staged binaries for $arch" >&2; exit 1; }
      make_deb "$v" "$arch"
    done
  done
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# On the host: build the binaries in the Go container, then package in debian:13-slim.
# ---------------------------------------------------------------------------------------------

. "$SELF/engine.sh"
cd "$REPO_ROOT"
[ -n "$OUTDIR" ] || OUTDIR=$REPO_ROOT/dist/app-deb
mkdir -p "$OUTDIR"
OUT=$(cd "$OUTDIR" && pwd)

for tool in git sha256sum; do
  command -v "$tool" > /dev/null 2>&1 || die "$tool is not installed"
done
for a in $ARCHES; do
  case $a in amd64 | arm64) ;; *) die "unknown architecture $a (amd64 or arm64)" ;; esac
done

version_from_git() {
  raw=$(git -C "$REPO_ROOT" describe --tags --always 2> /dev/null) || raw=$(git -C "$REPO_ROOT" rev-parse --short HEAD)
  v=${raw#v}
  v=$(printf '%s' "$v" | tr '-' '+' | tr -c 'A-Za-z0-9.+~' '.')
  case $v in
    [0-9]*) ;;
    *) v="0+git$v" ;;
  esac
  printf '%s' "$v"
}
[ -n "$VERSIONS" ] || VERSIONS=$(version_from_git)
for v in $VERSIONS; do
  case $v in [0-9]*) ;; *) die "version $v does not start with a digit" ;; esac
  case $v in *[!A-Za-z0-9.+~]*) die "version $v holds characters dpkg does not accept" ;; esac
done

# The deployment values: checked here, so a typo stops the build instead of shipping a broken default.
CA_TEXT=${NERONET_CONTROL_CA_PEM:-}
if [ -z "$CA_TEXT" ] && [ -n "${NERONET_CONTROL_CA_FILE:-}" ]; then
  [ -f "$NERONET_CONTROL_CA_FILE" ] || die "NERONET_CONTROL_CA_FILE is not a file"
  CA_TEXT=$(cat "$NERONET_CONTROL_CA_FILE")
fi
CONTROL_URL=${NERONET_CONTROL_URL:-}
if [ -n "$CA_TEXT" ] && [ -z "$CONTROL_URL" ]; then die "a CA is given without NERONET_CONTROL_URL"; fi
if [ -n "$CONTROL_URL" ]; then
  printf '%s\n' "$CONTROL_URL" | grep -Eq "$URL_RE" || die "NERONET_CONTROL_URL must look like https://host[:port] (no path, no spaces)"
fi
rm -rf "$OUT/stage" "$OUT/pkg"
mkdir -p "$OUT/stage" "$OUT/pkg"
if [ -n "$CA_TEXT" ]; then
  printf '%s\n' "$CA_TEXT" | tr -d '\r' | sed -e 's/[[:space:]]*$//' -e '/^$/d' > "$OUT/stage/console-ca.pem"
  head -n 1 "$OUT/stage/console-ca.pem" | grep -qx -e '-----BEGIN CERTIFICATE-----' || die "the CA must be PEM certificates (it does not start with BEGIN CERTIFICATE)"
  # Certificates only: a private key pasted by mistake must never end up in a public download.
  bad=$(grep -v -E '^-----(BEGIN|END) CERTIFICATE-----$|^[A-Za-z0-9+/=]+$' "$OUT/stage/console-ca.pem" || true)
  [ -z "$bad" ] || die "the CA holds something other than PEM certificate blocks"
  tail -n 1 "$OUT/stage/console-ca.pem" | grep -qx -e '-----END CERTIFICATE-----' || die "the CA does not end with END CERTIFICATE"
  grep -v -e '-----' "$OUT/stage/console-ca.pem" | base64 -d > /dev/null 2>&1 || die "the CA is not valid base64"
fi
if [ -n "$CONTROL_URL" ]; then echo "deployment: console $CONTROL_URL$([ -s "$OUT/stage/console-ca.pem" ] && echo ', pinned CA')"; else echo "deployment: none (generic package)"; fi

echo "== build static binaries for: $ARCHES"
wait_quiet
$ENGINE run --rm -e ARCHES="$ARCHES" -v "$(HOST_PATH "$REPO_ROOT")":/src:ro -v "$(HOST_PATH "$OUT")":/out -v neronet-gomod:/go/pkg/mod -v neronet-gocache:/root/.cache/go-build \
  -w /src "$GOIMG" sh -c 'set -eu
for arch in $ARCHES; do
  mkdir -p /out/stage/$arch
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -buildvcs=false -tags awg -ldflags="-s -w" -o /out/stage/$arch/neronet-appd ./cmd/neronet-appd
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/stage/$arch/neronet-appctl ./cmd/neronet-appctl
done' || die "building the binaries failed"

echo "== package in $DEBIMG: $VERSIONS"
wait_quiet
$ENGINE run --rm -e NERONET_CONTROL_URL="$CONTROL_URL" -v "$(HOST_PATH "$REPO_ROOT")":/src:ro -v "$(HOST_PATH "$OUT")":/out "$DEBIMG" \
  sh /src/scripts/dev/build-neronet-app-package.sh --package --arches "$ARCHES" --versions "$VERSIONS" \
  || die "packaging failed"

echo "== checksums"
for v in $VERSIONS; do
  for a in $ARCHES; do
    [ -s "$OUT/pkg/neronet-app_${v}_${a}.deb" ] || die "neronet-app_${v}_${a}.deb was not built"
  done
done
(cd "$OUT/pkg" && sha256sum ./*.deb | sed 's| \./| |' > SHA256SUMS && sha256sum -c SHA256SUMS && ls -l ./*.deb SHA256SUMS)
