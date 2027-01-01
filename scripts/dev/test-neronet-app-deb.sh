#!/bin/sh
# Usage: test-neronet-app-deb.sh
#
# Builds the neronet-app .deb (the service neronet-appd and neronet-appctl) and tests it in clean Debian
# containers: install, upgrade, remove and purge. Every step prints PASS or FAIL; the exit status is 0 only if
# every step passed. One container at a time: it waits while another test container is running.
#
#   build     the two binaries are built static in golang, the package in debian:13-slim with dpkg-deb
#   install   only the package's own files appear; nothing of another package changes; resolv.conf is as it was
#   upgrade   a changed configuration file and the stored keys survive; the version changes
#   remove    the files go, the configuration and the keys stay, and a kill switch / resolver entry the service
#             left is taken away (a lockdown must not outlive the service that could lift it)
#   purge     the configuration and the keys go too, and the package is gone from dpkg
set -eu
. "$(dirname "$0")/engine.sh"
cd "$REPO_ROOT"

GOIMG=docker.io/library/golang:1.27.5
DEBIMG=docker.io/library/debian:13-slim
OUT=$REPO_ROOT/dist/app-deb
rm -rf "$OUT"
mkdir -p "$OUT/stage" "$OUT/pkg"

# NERONET_TEST_IGNORE: a container of this machine, by part of its name, that has nothing to do with the tests.
quiet() {
  $ENGINE ps --format '{{.Names}} {{.Image}}' | grep -v -e "${NERONET_TEST_IGNORE:-^$}" | grep -v 'neronet-gateway-systemd-test' \
    | grep -c -E 'node:22|golang|postgres|valkey|xray|debian' || true
}
wait_quiet() {
  waited=0
  while [ "$(quiet)" -gt 0 ]; do
    [ "$waited" -lt 1800 ] || die "another test container kept running for 30 minutes"
    [ "$waited" -ne 0 ] || echo "waiting: another test container is running"
    sleep 30
    waited=$((waited + 30))
  done
}

FAILED=0
pass() { echo "PASS: $*"; }
fail() {
  echo "FAIL: $*"
  FAILED=$((FAILED + 1))
}

echo "== build"
wait_quiet
$ENGINE run --rm -v "$(HOST_PATH "$REPO_ROOT")":/src -v "$(HOST_PATH "$OUT")":/out -v neronet-gomod:/go/pkg/mod -v neronet-gocache:/root/.cache/go-build \
  -w /src "$GOIMG" sh -c 'CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -tags awg -ldflags="-s -w" -o /out/stage/neronet-appd ./cmd/neronet-appd \
    && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o /out/stage/neronet-appctl ./cmd/neronet-appctl' \
  || die "building the binaries failed"
[ -s "$OUT/stage/neronet-appd" ] && [ -s "$OUT/stage/neronet-appctl" ] && pass "both binaries built (static)" || die "no binaries"

# The package tree is made inside Debian: dpkg-deb, not the host, decides owners and modes.
cat > "$OUT/make-deb.sh" <<'XX'
#!/bin/sh
set -eu
V=$1
ROOT=/src
P=/tmp/pkg/neronet-app_${V}_amd64
rm -rf "$P"
mkdir -p "$P/DEBIAN" "$P/usr/sbin" "$P/usr/bin" "$P/usr/lib/systemd/system" "$P/etc/neronet-app" "$P/usr/share/doc/neronet-app"
install -m 0755 /out/stage/neronet-appd "$P/usr/sbin/neronet-appd"
install -m 0755 /out/stage/neronet-appctl "$P/usr/bin/neronet-appctl"
install -m 0644 "$ROOT/packaging/linux-app/neronet-app.service" "$P/usr/lib/systemd/system/neronet-app.service"
install -m 0644 "$ROOT/packaging/linux-app/appd.env" "$P/etc/neronet-app/appd.env"
install -m 0644 "$ROOT/packaging/linux-app/README.md" "$P/usr/share/doc/neronet-app/README.md"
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
echo /etc/neronet-app/appd.env > "$P/DEBIAN/conffiles"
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
Architecture: amd64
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
find "$P" -type d -exec chmod 0755 {} +
dpkg-deb --root-owner-group --build "$P" "/out/pkg/neronet-app_${V}_amd64.deb" > /dev/null
XX
wait_quiet
$ENGINE run --rm -v "$(HOST_PATH "$REPO_ROOT")":/src:ro -v "$(HOST_PATH "$OUT")":/out "$DEBIMG" sh -c 'sh /out/make-deb.sh 0.0.1 && sh /out/make-deb.sh 0.0.2' \
  || die "building the packages failed"
[ -s "$OUT/pkg/neronet-app_0.0.1_amd64.deb" ] && [ -s "$OUT/pkg/neronet-app_0.0.2_amd64.deb" ] && pass "two package versions built" || die "no packages"

# The test itself, in a clean Debian that is thrown away.
cat > "$OUT/inside.sh" <<'XX'
#!/bin/sh
set -u
ok() { echo "PASS: $*"; }
no() { echo "FAIL: $*"; }
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq > /dev/null 2>&1
apt-get install -y -qq --no-install-recommends iproute2 nftables > /dev/null 2>&1

snap() { (find /etc /usr /var/lib /opt /srv /root /home -xdev \( -path /var/lib/dpkg -o -path /var/lib/apt -o -path /var/lib/systemd -o -path /etc/ld.so.cache \) -prune -o -print 2> /dev/null; find /etc /usr -xdev -type f -exec md5sum {} + 2> /dev/null) | sort; }
snap > /tmp/before.txt
cp /etc/resolv.conf /tmp/resolv.before 2> /dev/null || true

echo "== install"
dpkg -i /pkg/neronet-app_0.0.1_amd64.deb > /tmp/inst.log 2>&1 && ok "dpkg -i installs the package" || { no "install: $(tail -5 /tmp/inst.log)"; exit 1; }
snap > /tmp/after.txt
added=$(diff /tmp/before.txt /tmp/after.txt | grep '^<' | grep -v -E 'ldconfig|ld.so' || true)
[ -z "$added" ] && ok "nothing that was there before changed or went away" || no "changed: $(echo "$added" | head -5)"
extra=$(diff /tmp/before.txt /tmp/after.txt | grep '^>' | grep -v -E 'neronet-app|neronet/|/etc/neronet-app|appd.env|neronet-appd|neronet-appctl|^> [0-9a-f]{32} ' || true)
[ -z "$extra" ] && ok "every new path belongs to neronet-app" || no "files outside the package appeared: $(echo "$extra" | head -5)"
dpkg -L neronet-app | grep -v -E '^(/usr/sbin/neronet-appd|/usr/bin/neronet-appctl|/usr/lib/systemd/system/neronet-app.service|/etc/neronet-app(/appd.env)?|/usr/share/doc/neronet-app(/.*)?|/usr/share/doc|/usr|/usr/sbin|/usr/bin|/usr/lib|/usr/lib/systemd|/usr/lib/systemd/system|/etc|/\.|/usr/share|)$' | grep . > /tmp/stray.txt
[ ! -s /tmp/stray.txt ] && ok "the package owns only its own paths" || no "stray paths: $(cat /tmp/stray.txt)"
cmp -s /etc/resolv.conf /tmp/resolv.before && ok "/etc/resolv.conf is untouched" || no "resolv.conf changed"
[ "$(stat -c %a /usr/sbin/neronet-appd)" = 755 ] && [ "$(stat -c %U /usr/sbin/neronet-appd)" = root ] && ok "the service binary is root-owned and not writable by others" || no "binary mode"
/usr/bin/neronet-appctl 2>&1 | grep -q usage && ok "neronet-appctl runs" || no "neronet-appctl does not run"
/usr/sbin/neronet-appd -h 2>&1 | grep -q control-url && ok "neronet-appd runs" || no "neronet-appd does not run"
grep -q 'ExecStart=/usr/sbin/neronet-appd' /usr/lib/systemd/system/neronet-app.service && ok "the unit starts the service" || no "unit"
grep -q 'StateDirectoryMode=0700' /usr/lib/systemd/system/neronet-app.service && ok "the unit keeps the state private (0700)" || no "unit state mode"
[ ! -e /etc/systemd/system/multi-user.target.wants/neronet-app.service ] && ok "the package did not enable the service" || no "the service was enabled"

echo "== upgrade"
echo "# local change" >> /etc/neronet-app/appd.env
mkdir -p /var/lib/neronet-app && echo keys > /var/lib/neronet-app/marker && chmod 700 /var/lib/neronet-app
dpkg -i /pkg/neronet-app_0.0.2_amd64.deb > /tmp/up.log 2>&1 && ok "dpkg -i upgrades the package" || no "upgrade: $(tail -5 /tmp/up.log)"
[ "$(dpkg-query -W -f='${Version}' neronet-app)" = 0.0.2 ] && ok "the version is 0.0.2" || no "version"
grep -q '# local change' /etc/neronet-app/appd.env && ok "a locally changed configuration file survives the upgrade" || no "the configuration was overwritten"
[ "$(cat /var/lib/neronet-app/marker)" = keys ] && ok "the stored state survives the upgrade" || no "state lost"

echo "== remove"
nft add table inet neronet-app 2> /dev/null && nft 'add chain inet neronet-app output { type filter hook output priority filter; policy accept; }' 2> /dev/null
nft list table inet neronet-app > /dev/null 2>&1 && ok "(a kill switch table is in place, as a lockdown would leave it)" || no "could not create the table; the NET_ADMIN capability is needed"
dpkg -r neronet-app > /tmp/rm.log 2>&1 && ok "dpkg -r removes the package" || no "remove: $(tail -5 /tmp/rm.log)"
[ ! -e /usr/sbin/neronet-appd ] && [ ! -e /usr/bin/neronet-appctl ] && ok "the binaries are gone" || no "binaries remain"
nft list table inet neronet-app > /dev/null 2>&1 && no "the kill switch outlived the package" || ok "the kill switch table is gone with the package"
[ -f /etc/neronet-app/appd.env ] && [ -f /var/lib/neronet-app/marker ] && ok "the configuration and the keys stay after remove" || no "remove took the configuration or the keys"

echo "== purge"
dpkg -P neronet-app > /tmp/purge.log 2>&1 && ok "dpkg -P purges the package" || no "purge: $(tail -5 /tmp/purge.log)"
[ ! -e /etc/neronet-app ] && [ ! -e /var/lib/neronet-app ] && ok "the configuration and the keys are gone" || no "purge left: $(ls -d /etc/neronet-app /var/lib/neronet-app 2> /dev/null)"
dpkg -l neronet-app 2>&1 | grep -q '^ii' && no "still installed" || ok "dpkg no longer lists it as installed"
snap > /tmp/end.txt
left=$(diff /tmp/before.txt /tmp/end.txt | grep -v -E 'ldconfig|ld.so' | grep . || true)
[ -z "$left" ] && ok "the machine is as it was before the package" || no "left behind: $(echo "$left" | head -5)"
XX
wait_quiet
$ENGINE run --rm --cap-add NET_ADMIN -v "$(HOST_PATH "$OUT/pkg")":/pkg:ro -v "$(HOST_PATH "$OUT")":/t:ro "$DEBIMG" sh /t/inside.sh > "$OUT/inside.out" 2>&1 || true
cat "$OUT/inside.out"
grep -c '^FAIL' "$OUT/inside.out" > "$OUT/inside.fails" || true
inside_fails=$(cat "$OUT/inside.fails")
FAILED=$((FAILED + inside_fails))
grep -q '^PASS: dpkg -P purges' "$OUT/inside.out" || fail "the test did not run to the end"

echo
if [ "$FAILED" -ne 0 ]; then
  echo "FAILED: $FAILED step(s)"
  exit 1
fi
echo "PASS: every step"
