#!/bin/sh
# Usage: test-neronet-gateway-arm64.sh
#
# The neronet-gateway arm64 package, with the arm64 binaries it carries actually executed.
#
# Some container hosts (a WSL2 Podman machine among them) cannot register qemu with the kernel's
# binfmt_misc, so an arm64 container does not start ("exec format error"). This script needs no
# kernel support and changes nothing on the host: it runs in an ordinary amd64 container with
# qemu-user-static and starts each arm64 binary of the package explicitly through
# qemu-aarch64-static (user-mode emulation: the arm64 instructions are emulated, the system calls
# are the container's). It then
#   1. installs the arm64 .deb with dpkg --force-architecture (the maintainer scripts are
#      architecture-independent shell; the dependencies are the container's own) and checks the
#      same promises as test-neronet-gateway-package.sh: nothing started, enabled or opened,
#      users and modes, remove keeps configuration, purge deletes it;
#   2. checks with readelf that every binary is AArch64 and runs xray, the node and the relay;
#   3. runs tests/remotegw (real nginx, REALITY servers and clients, the DERP relay, the real node
#      binary against a stub control plane) with Xray, the node and the relay all being the
#      package's arm64 binaries under emulation.
#
# What it does not cover: systemd on arm64 (units are tested on amd64 by
# test-neronet-gateway-systemd.sh), and the arm64 kernel and libc of a real server. The
# binaries are static Go (and Xray is Go), which is why user-mode emulation is a fair stand-in
# for them; a final check on a real arm64 host remains the only full proof.
#
# Needs dist/gateway/neronet-gateway_*_arm64.deb from build-neronet-gateway-package.sh.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DIST=$ROOT/dist/gateway
ENGINE=${NERONET_ENGINE:-podman}

if command -v cygpath >/dev/null 2>&1; then
	winpath() { cygpath -m "$1"; }
else
	winpath() { printf '%s' "$1"; }
fi

set -- "$DIST"/neronet-gateway_*_arm64.deb
[ -f "$1" ] || { echo "FAIL: no arm64 package in $DIST; run scripts/dev/build-neronet-gateway-package.sh first" >&2; exit 1; }
[ "$#" -eq 1 ] || { echo "FAIL: more than one arm64 package in $DIST" >&2; exit 1; }
DEB=$(basename "$1")

# shellcheck disable=SC2016
timeout "${ARM64_TIMEOUT:-1800}" env MSYS_NO_PATHCONV=1 "$ENGINE" run --rm --cap-add NET_ADMIN \
	-e DEB="$DEB" \
	-v "$(winpath "$DIST"):/pkg:ro" \
	-v "$(winpath "$ROOT"):/src" \
	-v neronet-gomod:/go/pkg/mod \
	-v neronet-gocache:/root/.cache/go-build \
	-w /src docker.io/library/golang:1.26 sh -c '
set -eu
export DEBIAN_FRONTEND=noninteractive
step() { printf "\n== %s\n" "$*"; }
die() { printf "FAIL: %s\n" "$*" >&2; exit 1; }
QEMU=/usr/bin/qemu-aarch64-static

step "tools"
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends nginx libnginx-mod-stream openssl curl unzip iproute2 qemu-user-static binutils adduser >/dev/null
uname -m
$QEMU --version | head -1
systemctl stop nginx 2>/dev/null || true

step "the package is for arm64"
dpkg-deb -f /pkg/"$DEB" Architecture | grep -x arm64 || die "not an arm64 package"
mkdir -p /opt/arm64
dpkg-deb -x /pkg/"$DEB" /opt/arm64
for b in usr/lib/neronet-gateway/sovereign-node usr/lib/neronet-gateway/sovereign-derp-relay usr/lib/neronet-gateway/xray; do
	m=$(readelf -h /opt/arm64/$b | sed -n "s/^ *Machine: *//p")
	printf "%s: %s\n" "$b" "$m"
	case $m in *AArch64*) ;; *) die "$b is not AArch64" ;; esac
done

step "the arm64 binaries run (under qemu-aarch64-static)"
$QEMU /opt/arm64/usr/lib/neronet-gateway/xray version | head -1 | grep -F "Xray 26.11.9" | grep -F "linux/arm64" || die "xray is not the pinned arm64 release"
$QEMU /opt/arm64/usr/lib/neronet-gateway/sovereign-node -h 2>&1 | grep -F -- "-vless-listen" >/dev/null || die "the arm64 node does not know -vless-listen"
$QEMU /opt/arm64/usr/lib/neronet-gateway/sovereign-derp-relay -h 2>&1 | grep -F -- "-admission-url" >/dev/null || die "the arm64 relay does not know -admission-url"
echo "xray, node and relay start on arm64 instructions"

step "install the arm64 package: nothing started, enabled or opened"
listeners() { cat /proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6 2>/dev/null | awk "\$4 == \"0A\" || \$4 == \"07\" {print \$2, \$4}" | sort; }
mkdir -p /etc/other-service; echo keep >/etc/other-service/conf
before=$(listeners | sha256sum)
dpkg -i --force-architecture --force-depends /pkg/"$DEB" 2>&1 | grep -v "^(Reading\|^Selecting\|^Preparing\|^Unpacking" || true
dpkg -s neronet-gateway | grep -E "^(Status|Architecture):"
[ "$(listeners | sha256sum)" = "$before" ] || die "a listening socket appeared"
cat /proc/[0-9]*/comm 2>/dev/null | grep -E "^(sovereign-node|xray|nginx|qemu-aarch64-)" && die "a process was started" || true
[ "$(cat /etc/other-service/conf)" = keep ] || die "another service file changed"
for u in neronet-gw neronet-xray neronet-router neronet-relay; do
	getent passwd "$u" >/dev/null || die "user $u missing"
	case $(getent passwd "$u" | cut -d: -f7) in */nologin | */false) ;; *) die "$u has a login shell" ;; esac
done
[ "$(stat -c %a /etc/neronet-gateway/node.env)" = 600 ] || die "node.env is not 0600"
[ "$(stat -c "%U:%G %a" /etc/neronet-gateway/relay)" = "root:neronet-relay 750" ] || die "relay directory modes"

step "remove keeps configuration and users; purge deletes state, configuration and users"
echo operator-edit >>/etc/neronet-gateway/node.env
dpkg -r neronet-gateway >/dev/null
[ ! -e /usr/lib/neronet-gateway/xray ] || die "binaries survived remove"
grep -q operator-edit /etc/neronet-gateway/node.env || die "remove deleted the configuration"
getent passwd neronet-gw >/dev/null || die "remove deleted a user"
dpkg -P neronet-gateway >/dev/null
[ ! -e /etc/neronet-gateway ] || die "purge left the configuration"
for u in neronet-gw neronet-xray neronet-router neronet-relay; do ! getent passwd "$u" >/dev/null || die "purge left $u"; done
[ "$(cat /etc/other-service/conf)" = keep ] || die "purge touched another service"
echo "ARM64 INSTALL CHECKS PASSED"

step "real-binary tests with the arm64 binaries of the package under emulation"
mkdir -p /opt/wrap
for b in xray sovereign-node sovereign-derp-relay; do
	printf "#!/bin/sh\nexec %s /opt/arm64/usr/lib/neronet-gateway/%s \"\$@\"\n" "$QEMU" "$b" >/opt/wrap/$b
	chmod 0755 /opt/wrap/$b
done
XRAY_BIN=/opt/wrap/xray NODE_BIN=/opt/wrap/sovereign-node RELAY_BIN=/opt/wrap/sovereign-derp-relay \
	SWAP_SCRIPT=/opt/arm64/usr/sbin/neronet-443-swap \
	go test -tags rgwit -count=1 -v -timeout 1500s ./tests/remotegw/
echo "ARM64 REAL-BINARY TESTS PASSED"'
