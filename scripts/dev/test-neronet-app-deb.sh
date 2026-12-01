#!/bin/sh
# Usage: test-neronet-app-deb.sh
#
# Builds the neronet-app .deb (the service neronet-appd and neronet-appctl) with the release build script
# (scripts/dev/build-neronet-app-package.sh, fake versions here) and tests it in clean Debian
# containers: install, upgrade, remove and purge, and the package built for one deployment (the console address
# and its CA as conffiles, overridden by appd.env). Every step prints PASS or FAIL; the exit status is 0 only if
# every step passed. One container at a time: it waits while another test container is running.
#
#   build     the release build script: binaries static in golang, the package in debian:13-slim with dpkg-deb;
#             bad deployment values are refused; the deployment package is built for amd64 and arm64
#   install   only the package's own files appear; nothing of another package changes; resolv.conf is as it was
#   upgrade   a changed configuration file and the stored keys survive; the version changes
#   remove    the files go, the configuration and the keys stay, and a kill switch / resolver entry the service
#             left is taken away (a lockdown must not outlive the service that could lift it)
#   purge     the configuration and the keys go too, and the package is gone from dpkg
set -eu
. "$(dirname "$0")/engine.sh"
cd "$REPO_ROOT"

GOIMG=docker.io/library/golang:1.26.11
DEBIMG=docker.io/library/debian:13-slim
OUT=$REPO_ROOT/dist/app-deb
rm -rf "$OUT"
mkdir -p "$OUT/stage" "$OUT/pkg"

FAILED=0
pass() { echo "PASS: $*"; }
fail() {
  echo "FAIL: $*"
  FAILED=$((FAILED + 1))
}

echo "== build"
# The package is made by the release build script, the one code path of the .deb: here with fake versions,
# one architecture, and no deployment values.
env -u NERONET_CONTROL_URL -u NERONET_CONTROL_CA_PEM -u NERONET_CONTROL_CA_FILE \
  sh "$REPO_ROOT/scripts/dev/build-neronet-app-package.sh" --out "$OUT" --arches amd64 --versions "0.0.1 0.0.2" \
  || die "building the package failed"
[ -s "$OUT/stage/amd64/neronet-appd" ] && [ -s "$OUT/stage/amd64/neronet-appctl" ] && pass "both binaries built (static)" || die "no binaries"
[ -s "$OUT/pkg/neronet-app_0.0.1_amd64.deb" ] && [ -s "$OUT/pkg/neronet-app_0.0.2_amd64.deb" ] && pass "two package versions built" || die "no packages"

# The deployment values are checked before anything is built: a bad one stops the build, a private key is refused.
BUILD_SH=$REPO_ROOT/scripts/dev/build-neronet-app-package.sh
if NERONET_CONTROL_URL='http://console.example.org' sh "$BUILD_SH" --out "$OUT/bad" > /dev/null 2>&1; then fail "an http:// console address was accepted"; else pass "an address that is not https://host is refused"; fi
if NERONET_CONTROL_URL='https://console.example.org/path' sh "$BUILD_SH" --out "$OUT/bad" > /dev/null 2>&1; then fail "an address with a path was accepted"; else pass "an address with a path is refused"; fi
printf -- '-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----\n' > "$OUT/not-a-ca.pem"
if NERONET_CONTROL_URL='https://console.example.org' NERONET_CONTROL_CA_FILE="$OUT/not-a-ca.pem" sh "$BUILD_SH" --out "$OUT/bad" > /dev/null 2>&1; then fail "a private key was accepted as the CA"; else pass "a private key is refused as the CA"; fi
if NERONET_CONTROL_CA_PEM='x' sh "$BUILD_SH" --out "$OUT/bad" > /dev/null 2>&1; then fail "a CA without an address was accepted"; else pass "a CA without an address is refused"; fi

# A throwaway CA (the standard library makes it) and the deployment build: both architectures, two versions.
cat > "$OUT/genca.go" <<'XX'
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"time"
)

func main() {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	t := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test console CA"},
		NotBefore: time.Now(), NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	der, _ := x509.CreateCertificate(rand.Reader, t, t, &k.PublicKey, k)
	_ = pem.Encode(os.Stdout, &pem.Block{Type: "CERTIFICATE", Bytes: der})
}
XX
wait_quiet
$ENGINE run --rm -v "$(HOST_PATH "$OUT")":/out -w /out "$GOIMG" sh -c 'go run genca.go > ca.pem' || die "making the test CA failed"
grep -q 'BEGIN CERTIFICATE' "$OUT/ca.pem" || die "no test CA"
NERONET_CONTROL_URL='https://console.example.org' NERONET_CONTROL_CA_FILE="$OUT/ca.pem" \
  sh "$BUILD_SH" --out "$OUT/cfg" --arches "amd64 arm64" --versions "0.0.3 0.0.4" \
  || die "building the deployment package failed"
[ -s "$OUT/cfg/pkg/neronet-app_0.0.3_amd64.deb" ] && [ -s "$OUT/cfg/pkg/neronet-app_0.0.4_arm64.deb" ] && pass "the deployment package is built for amd64 and arm64, in two versions" || die "no deployment packages"
# ELF header: e_machine at offset 18 is 0xb7 for aarch64 and 0x3e for x86-64.
[ "$(od -An -tx1 -j18 -N1 "$OUT/cfg/stage/arm64/neronet-appd" | tr -d ' ')" = b7 ] && [ "$(od -An -tx1 -j18 -N1 "$OUT/cfg/stage/amd64/neronet-appd" | tr -d ' ')" = 3e ] \
  && pass "the arm64 binary is aarch64 and the amd64 one is x86-64" || fail "wrong machine type in the binaries"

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

# What the unit does with its EnvironmentFile lines, in its order and with later files overriding earlier ones,
# done by hand: the container has no systemd, so this is the unit's documented rule, not systemd itself.
unit_env() {
  for f in $(sed -n 's/^EnvironmentFile=-\{0,1\}//p' /usr/lib/systemd/system/neronet-app.service); do
    if [ -f "$f" ]; then set -a; . "$f"; set +a; fi
  done
}
flag_default() { (unit_env; /usr/sbin/neronet-appd -h 2>&1 | grep -A2 -- "^  -$1 " | grep -o 'default "[^"]*"' || true); }

echo "== generic package carries no deployment values"
dpkg -i /pkg/neronet-app_0.0.1_amd64.deb > /tmp/inst.log 2>&1 && ok "the generic package installs" || { no "install: $(tail -5 /tmp/inst.log)"; exit 1; }
[ ! -e /etc/neronet-app/deployment.env ] && [ ! -e /etc/neronet-app/console-ca.pem ] && ok "no deployment.env and no CA file in the generic package" || no "deployment files in the generic package"
[ -z "$(flag_default control-url)" ] && [ -z "$(flag_default control-ca)" ] && ok "the generic package defaults to no console and no CA (today's behaviour)" || no "generic defaults: $(flag_default control-url) $(flag_default control-ca)"
dpkg -P neronet-app > /dev/null 2>&1

echo "== deployment package (address and CA baked in as conffiles)"
cd /t/cfg/pkg && sha256sum -c SHA256SUMS > /tmp/sums.log 2>&1 && ok "SHA256SUMS checks all four packages" || no "checksums: $(cat /tmp/sums.log)"
cd /
[ "$(dpkg-deb -f /t/cfg/pkg/neronet-app_0.0.3_arm64.deb Architecture)" = arm64 ] && ok "the arm64 package says arm64" || no "arm64 architecture field"
dpkg -i /t/cfg/pkg/neronet-app_0.0.3_amd64.deb > /tmp/inst.log 2>&1 && ok "the deployment package installs" || { no "install: $(tail -5 /tmp/inst.log)"; exit 1; }
conf=$(dpkg-query -W -f='${Conffiles}
' neronet-app)
for c in /etc/neronet-app/appd.env /etc/neronet-app/deployment.env /etc/neronet-app/console-ca.pem; do
  echo "$conf" | grep -q "^ $c " && ok "$c is a conffile" || no "$c is not a conffile"
done
cmp -s /etc/neronet-app/console-ca.pem /t/ca.pem && ok "console-ca.pem is the CA the build was given" || no "CA file differs"
[ "$(flag_default control-url)" = 'default "https://console.example.org"' ] && ok "with no setting of its own the service gets the deployment's console address" || no "control-url default: $(flag_default control-url)"
[ "$(flag_default control-ca)" = 'default "/etc/neronet-app/console-ca.pem"' ] && ok "and pins the deployment's CA" || no "control-ca default: $(flag_default control-ca)"
cp /etc/neronet-app/appd.env /tmp/appd.env.orig
{ echo 'NERONET_APP_CONTROL_URL=https://other.example.org'; echo 'NERONET_APP_CONTROL_CA='; } >> /etc/neronet-app/appd.env
[ "$(flag_default control-url)" = 'default "https://other.example.org"' ] && ok "an address in appd.env overrides the baked one" || no "override: $(flag_default control-url)"
[ -z "$(flag_default control-ca)" ] && ok "an empty CA there removes the pin (system roots)" || no "CA override: $(flag_default control-ca)"
cp /tmp/appd.env.orig /etc/neronet-app/appd.env
echo "# local change" >> /etc/neronet-app/deployment.env
dpkg -i /t/cfg/pkg/neronet-app_0.0.4_amd64.deb > /tmp/up.log 2>&1 && ok "the deployment package upgrades" || no "upgrade: $(tail -5 /tmp/up.log)"
grep -q '# local change' /etc/neronet-app/deployment.env && grep -q 'console.example.org' /etc/neronet-app/deployment.env && ok "a locally changed deployment.env survives the upgrade" || no "deployment.env was overwritten"
dpkg -P neronet-app > /tmp/purge.log 2>&1 && ok "purge of the deployment package" || no "purge: $(tail -5 /tmp/purge.log)"
[ ! -e /etc/neronet-app ] && [ ! -e /var/lib/neronet-app ] && ok "purge removes deployment.env and the CA too" || no "purge left: $(ls -d /etc/neronet-app 2> /dev/null)"
snap > /tmp/end2.txt
left=$(diff /tmp/before.txt /tmp/end2.txt | grep -v -E 'ldconfig|ld.so' | grep . || true)
[ -z "$left" ] && ok "the machine is as it was before the deployment package" || no "left behind: $(echo "$left" | head -5)"
echo "done"
XX
wait_quiet
$ENGINE run --rm --cap-add NET_ADMIN -v "$(HOST_PATH "$OUT/pkg")":/pkg:ro -v "$(HOST_PATH "$OUT")":/t:ro "$DEBIMG" sh /t/inside.sh > "$OUT/inside.out" 2>&1 || true
cat "$OUT/inside.out"
grep -c '^FAIL' "$OUT/inside.out" > "$OUT/inside.fails" || true
inside_fails=$(cat "$OUT/inside.fails")
FAILED=$((FAILED + inside_fails))
grep -q '^done$' "$OUT/inside.out" || fail "the test did not run to the end"

echo
if [ "$FAILED" -ne 0 ]; then
  echo "FAILED: $FAILED step(s)"
  exit 1
fi
echo "PASS: every step"
