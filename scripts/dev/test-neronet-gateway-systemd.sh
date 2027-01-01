#!/bin/sh
# Usage: test-neronet-gateway-systemd.sh [<older package.deb>]
#
# Runs the neronet-gateway units under a real systemd (PID 1 of a throw-away privileged
# container, of this machine's architecture) to check what static inspection cannot:
#   - the hardened node unit really starts with the real binary (ProtectSystem=strict, the system
#     call filter, an empty capability set, memory limit applied);
#   - under that sandbox the node still tells the control plane the addresses it is reached at;
#   - with an older package given: an update from it and the way back keep the node's identity and settings;
#   - Xray, under its own user, runs exactly while the node's configuration file exists: not
#     before, restarted when the file changes, stopped when it is removed, and not started at all
#     for a unit the operator did not enable;
#   - Xray cannot read the node's state directory, only its private copy.
# The file the node writes is imitated by hand here (the node writing it is tested with the real
# binary in tests/remotegw); everything on the systemd side is real.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DIST=$ROOT/dist/gateway
ENGINE=${NERONET_ENGINE:-podman}
NAME=neronet-gateway-systemd-test
IMGTAG=localhost/neronet-systemd-test:debian13

if command -v cygpath >/dev/null 2>&1; then
	winpath() { cygpath -m "$1"; }
else
	winpath() { printf '%s' "$1"; }
fi
pm() { MSYS_NO_PATHCONV=1 "$ENGINE" "$@"; }
die() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}

OLDER=${1:-}
[ -z "$OLDER" ] || [ -f "$OLDER" ] || die "no such package: $OLDER"
case $(uname -m) in
x86_64) ARCH=amd64 ;;
aarch64 | arm64) ARCH=arm64 ;;
*) die "no package for $(uname -m)" ;;
esac
set -- "$DIST"/neronet-gateway_*_"$ARCH".deb
[ -f "$1" ] || die "no $ARCH package in $DIST"
DEB=$(basename "$1")
command -v go >/dev/null 2>&1 || die "go is not installed"

WORK=$(mktemp -d)
[ -z "$OLDER" ] || cp "$OLDER" "$WORK/older.deb"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH=$ARCH go test -c -tags rgwit -o "$WORK/remotegw.test" ./tests/remotegw)
trap 'pm rm -f -t 2 "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

if ! pm image exists "$IMGTAG" 2>/dev/null; then
	printf '== building %s\n' "$IMGTAG"
	cat >"$WORK/Containerfile" <<'EOF'
FROM docker.io/library/debian:13-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus procps iproute2 util-linux ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF
	timeout 600 "$ENGINE" build -q -t "$IMGTAG" "$(winpath "$WORK")"
	# A build has ended without an error and left no image; "run" then only said that it could not pull one.
	pm image inspect "$IMGTAG" >/dev/null || {
		pm images -a >&2
		die "the build left no image $IMGTAG"
	}
fi

cat >"$WORK/inner.sh" <<'EOF'
set -eu
step() { printf '\n== %s\n' "$*"; }
die() { printf 'FAIL: %s\n' "$*" >&2; for u in neronet-gateway-node neronet-gateway-xray; do systemctl status --no-pager -n 15 "$u.service" 2>&1 | cut -c1-200 | head -30; done; journalctl -u neronet-gateway-xray.service --no-pager -n 12 -o cat 2>&1 | cut -c1-700; ls -laR /run/neronet-gateway-xray 2>&1 | head -20; ls -la /var/lib/neronet-gateway/xray 2>&1; exit 1; }
active(){ systemctl is-active --quiet "$1"; }
wait_until() { # seconds description command...
	n=$1; d=$2; shift 2
	i=0
	while [ "$i" -lt "$((n * 4))" ]; do
		if "$@"; then return 0; fi
		sleep 0.25; i=$((i + 1))
	done
	die "timed out: $d"
}
pidof_unit() { systemctl show -p MainPID --value "$1"; }

step "systemd is PID 1"
systemctl is-system-running --wait >/dev/null 2>&1 || true
systemctl --version | head -1

if [ -f /w/older.deb ]; then
	step "update from an older package and back: identity and settings stay"
	run_of() { # the running program is the one the installed package brought
		wait_until 20 "the node of $1" active neronet-gateway-node.service
		wait_until 15 "the node process of $1" sh -c 'cmp -s /proc/$(systemctl show -p MainPID --value neronet-gateway-node.service)/exe /usr/lib/neronet-gateway/sovereign-node'
		pid=$(pidof_unit neronet-gateway-node.service)
		sleep 8 # RestartSec is 5: a node that keeps failing has another process by now
		{ active neronet-gateway-node.service && [ "$(pidof_unit neronet-gateway-node.service)" = "$pid" ]; } || die "the node of $1 does not stay up"
	}
	kept() { sha256sum /etc/neronet-gateway/node.env /etc/neronet-gateway/relay.env /etc/neronet-gateway/relay/credential /var/lib/neronet-gateway/node_identity.key; }
	apt-get update -qq >/dev/null
	apt-get install -y -qq --no-install-recommends /w/older.deb >/dev/null
	echo '# a line of the operator' | tee -a /etc/neronet-gateway/node.env >>/etc/neronet-gateway/relay.env
	echo kept >/etc/neronet-gateway/relay/credential
	systemctl daemon-reload
	systemctl start neronet-gateway-node.service
	run_of "the older package"
	wait_until 20 "an identity" test -s /var/lib/neronet-gateway/node_identity.key
	before=$(kept)
	older=$(dpkg-query -W -f '${Version}' neronet-gateway)
	for deb in /pkg/"$DEB" /w/older.deb; do
		dpkg -i --force-confold "$deb" >/dev/null 2>&1 || die "dpkg -i $deb"
		systemctl restart neronet-gateway-node.service
		run_of "$(dpkg-query -W -f '${Version}' neronet-gateway)"
		[ "$(kept)" = "$before" ] || die "identity or settings changed with $deb"
		echo "$(dpkg-query -W -f '${Version}' neronet-gateway): runs, identity and settings as before"
	done
	[ "$(dpkg-query -W -f '${Version}' neronet-gateway)" = "$older" ] || die "not back on the older package"
	systemctl stop neronet-gateway-node.service
	dpkg -P neronet-gateway >/dev/null 2>&1
fi

step "install"
apt-get install -y -qq --no-install-recommends /pkg/"$DEB" >/dev/null 2>&1 || {
	apt-get update -qq >/dev/null; apt-get install -y -qq --no-install-recommends /pkg/"$DEB" >/dev/null; }
apt-get install -y -qq --no-install-recommends openssl >/dev/null 2>&1 || true
systemctl daemon-reload
active neronet-gateway-xray.service && die "xray started by install" || true
active neronet-gateway-node.service && die "node started by install" || true

step "the hardened node unit starts with the real binary"
systemctl start neronet-gateway-node.service
wait_until 20 "node active" active neronet-gateway-node.service
wait_until 15 "the node process to exec the binary" sh -c '[ "$(cat /proc/$(systemctl show -p MainPID --value neronet-gateway-node.service)/comm 2>/dev/null)" = sovereign-node ]'
pid=$(pidof_unit neronet-gateway-node.service)
[ "$(stat -c %U /proc/"$pid")" = neronet-gw ] || die "node does not run as neronet-gw"
grep -E '^(CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/"$pid"/status
grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/"$pid"/status || die "node has effective capabilities"
grep -q '^CapBnd:[[:space:]]*0000000000000000' /proc/"$pid"/status || die "node has a capability bounding set"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$pid"/status || die "NoNewPrivileges not applied"
grep -q '^Seccomp:[[:space:]]*2' /proc/"$pid"/status || die "no seccomp filter"
systemctl show -p MemoryMax -p CPUQuotaPerSecUSec -p IOSchedulingClass -p TasksMax neronet-gateway-node.service
[ "$(systemctl show -p MemoryMax --value neronet-gateway-node.service)" = 402653184 ] || die "MemoryMax not applied"
wait_until 20 "identity key written into the state directory" test -s /var/lib/neronet-gateway/node_identity.key
stat -c '%U %a %n' /var/lib/neronet-gateway /var/lib/neronet-gateway/node_identity.key
step "what the node listens on"
ss -Hltnup | awk '{print $1, $5, $7}' | sort -u
# Without a control plane the data plane stays down, so the device SOCKS is not up here; the real
# binary against a stub control plane is tested in tests/remotegw.
ss -Hltnup | awk '{print $1, $5, $7}' | sort -u
ss -Hltn | awk '{print $4}' | grep -E '^(0.0.0.0|\*|\[::\]):' && die "a TCP listener on a public address" || true
journalctl -u neronet-gateway-node.service --no-pager -n 8 | cut -c1-200

step "the node tells where it is reached, from inside its sandbox"
NODE_UNIT=neronet-gateway-node.service /w/remotegw.test -test.run '^TestTheInstalledUnitDeclaresItsAddresses$' -test.v 2>&1 | tee /tmp/unit.log
grep -q '^--- PASS: TestTheInstalledUnitDeclaresItsAddresses' /tmp/unit.log || die "the node does not declare its addresses"
systemctl start neronet-gateway-node.service
wait_until 20 "node active again" active neronet-gateway-node.service

step "Xray is not started without the file, nor without being enabled"
systemctl enable --now neronet-gateway-xray.path >/dev/null 2>&1
active neronet-gateway-xray.service && die "xray runs with no configuration" || true
[ -f /var/lib/neronet-gateway/xray/config.json ] && die "a configuration exists already" || true

# A configuration like the node writes: REALITY on loopback, no clients (the test is the unit).
priv=$(/usr/lib/neronet-gateway/xray x25519 | sed -n 's/^PrivateKey: *//p')
mkcfg() { # shortid
	cat <<JSON
{"log":{"loglevel":"warning"},"inbounds":[{"tag":"reality-in","listen":"127.0.0.1","port":8445,"protocol":"vless","settings":{"clients":[],"decryption":"none"},"streamSettings":{"network":"tcp","security":"reality","realitySettings":{"show":false,"dest":"127.0.0.1:9","xver":0,"serverNames":["nero.example.test"],"privateKey":"$priv","shortIds":["$1"]}}}],"outbounds":[{"tag":"block","protocol":"blackhole"}]}
JSON
}
put() { # as the node: its own user, 0600, by rename
	d=/var/lib/neronet-gateway/xray
	mkcfg "$1" | runuser -u neronet-gw -- sh -c "umask 077; cat >$d/.tmp && mv $d/.tmp $d/config.json"
}
put 0123456789abcdef
sleep 3
active neronet-gateway-xray.service && die "xray started although the operator never enabled the service" || true

step "enabled: Xray follows the file"
systemctl enable neronet-gateway-xray.service >/dev/null 2>&1
put 0123456789abcdef
wait_until 15 "xray active after the file appeared" active neronet-gateway-xray.service
wait_until 15 "the xray process to exec the binary" sh -c '[ "$(cat /proc/$(systemctl show -p MainPID --value neronet-gateway-xray.service)/comm 2>/dev/null)" = xray ]'
x1=$(pidof_unit neronet-gateway-xray.service)
[ "$(stat -c %U /proc/"$x1")" = neronet-xray ] || die "xray does not run as neronet-xray"
grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/"$x1"/status || die "xray has capabilities"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$x1"/status || die "xray: NoNewPrivileges not applied"
wait_until 10 "xray listening on loopback 8445" sh -c "ss -Hltn | grep -q '127.0.0.1:8445'"
ss -Hltn | awk '{print $4}' | grep -E ':8445$' | grep -v '^127.0.0.1:' && die "xray listens beyond loopback" || true
echo "xray main pid $x1, user neronet-xray, listening on 127.0.0.1:8445"
[ "$(systemctl show -p MemoryMax --value neronet-gateway-xray.service)" = 536870912 ] || die "xray MemoryMax not applied"

step "xray cannot read the node's state; it holds only a private copy"
if runuser -u neronet-xray -- cat /var/lib/neronet-gateway/xray/config.json >/dev/null 2>&1; then die "neronet-xray can read the node's file"; fi
ls -l /run/neronet-gateway-xray/ 2>&1 | head -3
[ "$(stat -c "%U %a" /run/neronet-gateway-xray/config.json)" = "neronet-xray 400" ] || die "the private copy is not neronet-xray 0400"
cmp /var/lib/neronet-gateway/xray/config.json /run/neronet-gateway-xray/config.json || die "the private copy is another file"

step "a link of the node to a file of root is not followed"
echo of-root-only >/root/of-root && chmod 0600 /root/of-root
systemctl stop neronet-gateway-xray.path neronet-gateway-xray.service
mv /var/lib/neronet-gateway/xray/config.json /root/kept
runuser -u neronet-gw -- ln -s /root/of-root /var/lib/neronet-gateway/xray/config.json
[ -e /var/lib/neronet-gateway/xray/config.json ] || die "the link does not lead to the file"
systemctl start neronet-gateway-xray.service 2>/dev/null && die "xray started with a file of root" || true
grep -rqs of-root-only /run/neronet-gateway-xray && die "xray was given a file of root" || true
systemctl stop neronet-gateway-xray.service
mv -f /root/kept /var/lib/neronet-gateway/xray/config.json
systemctl reset-failed neronet-gateway-xray.service
systemctl start neronet-gateway-xray.path neronet-gateway-xray.service
wait_until 15 "xray active again" active neronet-gateway-xray.service
x1=$(pidof_unit neronet-gateway-xray.service)

step "a changed file restarts Xray"
put fedcba9876543210
wait_until 15 "a new xray process" sh -c "[ \"\$(systemctl show -p MainPID --value neronet-gateway-xray.service)\" != \"$x1\" ] && systemctl is-active --quiet neronet-gateway-xray.service"
echo "restarted: pid $x1 -> $(pidof_unit neronet-gateway-xray.service)"

step "a removed file stops Xray"
rm -f /var/lib/neronet-gateway/xray/config.json
wait_until 15 "xray stopped after the file was removed" sh -c '! systemctl is-active --quiet neronet-gateway-xray.service'
ss -Hltn | grep -q '127.0.0.1:8445' && die "port 8445 still open" || true

step "the node unit cannot reach the cloud metadata address, whatever its userspace checks decide"
deny=$(systemctl show -p IPAddressDeny --value neronet-gateway-node.service)
echo "IPAddressDeny=$deny"
case $deny in *169.254.0.0/16*) ;; *) die "the node unit does not deny 169.254.0.0/16" ;; esac
ip addr add 169.254.169.254/32 dev lo
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout /tmp/meta.key -out /tmp/meta.crt -subj /CN=meta -days 1 2>/dev/null
openssl s_server -quiet -accept 169.254.169.254:8999 -cert /tmp/meta.crt -key /tmp/meta.key >/dev/null 2>&1 &
meta_pid=$!
sleep 1
reach() { systemd-run --wait --pipe "$@" sh -c 'echo | timeout 4 openssl s_client -connect 169.254.169.254:8999 2>&1 | grep -c "BEGIN CERTIFICATE"' 2>/dev/null | tail -1; }
[ "$(reach)" = 1 ] || die "the test listener at 169.254.169.254 is not reachable without the property"
# The kernel of some hosts and VMs has no cgroup BPF, where systemd silently cannot filter: a control
# with IPAddressDeny=any tells which case this is, and the behaviour is only asserted where it works.
if [ "$(reach -p IPAddressDeny=any)" = 0 ]; then
	[ "$(reach -p IPAddressDeny=169.254.0.0/16)" = 0 ] || die "a unit with IPAddressDeny reached 169.254.169.254"
	echo "169.254.169.254: reachable from an ordinary unit, refused under the node unit's setting"
else
	echo "NOTE: this kernel does not enforce IPAddressDeny (cgroup BPF unavailable here): the setting is checked as set, its effect is not"
fi
kill "$meta_pid" 2>/dev/null || true
ip addr del 169.254.169.254/32 dev lo

step "the relay: not without its certificate, then under its own user, refusing everyone with no admission snapshot"
systemctl start neronet-gateway-relay.service 2>/dev/null || true
active neronet-gateway-relay.service && die "the relay started without a certificate" || true
rd=/etc/neronet-gateway/relay
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout $rd/tls.key -out $rd/tls.crt \
	-subj /CN=relay.example.test -days 2 -addext subjectAltName=DNS:relay.example.test 2>/dev/null
printf 'nrr1_%s\n' 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef >$rd/credential
chown root:neronet-relay $rd/tls.key $rd/tls.crt $rd/credential
chmod 0640 $rd/tls.key $rd/credential
printf 'SOVEREIGN_RELAY_ADMISSION_URL=https://127.0.0.1:9/v4/control/relay/admission\n' >/etc/neronet-gateway/relay.env
systemctl start neronet-gateway-relay.service
wait_until 20 "the relay process to exec the binary" sh -c '[ "$(cat /proc/$(systemctl show -p MainPID --value neronet-gateway-relay.service)/comm 2>/dev/null)" = sovereign-derp- ]'
rp=$(pidof_unit neronet-gateway-relay.service)
[ "$(stat -c %U /proc/"$rp")" = neronet-relay ] || die "the relay does not run as neronet-relay"
grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/"$rp"/status || die "the relay has capabilities"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$rp"/status || die "relay: NoNewPrivileges not applied"
[ "$(systemctl show -p MemoryMax --value neronet-gateway-relay.service)" = 268435456 ] || die "relay MemoryMax not applied"
wait_until 10 "the relay listening on loopback 8447" sh -c "ss -Hltn | grep -q '127.0.0.1:8447'"
ss -Hltn | awk '{print $4}' | grep -E ':8447$' | grep -v '^127.0.0.1:' && die "the relay listens beyond loopback" || true
status=$(printf 'GET /healthz HTTP/1.0\r\n\r\n' | openssl s_client -quiet -connect 127.0.0.1:8447 -servername relay.example.test 2>/dev/null | head -1 | tr -d '\r')
echo "relay /healthz without an admission snapshot: $status"
case $status in *503*) ;; *) die "the relay is not refusing with no admission snapshot" ;; esac
systemctl stop neronet-gateway-relay.service

step "the stand-in: not without its key, then under its own user, on loopback, with nobody to ask"
systemctl start neronet-gateway-standin.service 2>/dev/null || true
active neronet-gateway-standin.service && die "the stand-in started without a key" || true
sd=/var/lib/neronet-gateway-standin
runuser -u neronet-standin -- /usr/lib/neronet-gateway/neronet-standin -init -state-dir $sd || die "the stand-in cannot make its key"
[ "$(stat -c '%U %a' $sd/standin.key)" = "neronet-standin 600" ] || die "the key of the stand-in: $(stat -c '%U %a' $sd/standin.key)"
# Any two do as the keys of the judge and of home: neither answers here.
cat >/etc/neronet-gateway/standin.env <<ENV
NERONET_STANDIN_JUDGE_URL=https://127.0.0.1:9
NERONET_STANDIN_JUDGE_KEY=$(openssl rand -hex 32)
NERONET_STANDIN_HOME_KEY=$(openssl rand -hex 32)
NERONET_STANDIN_TLS_NAME=standby.example.test
NERONET_STANDIN_ACME_ACCEPT_TERMS=true
NERONET_STANDIN_ACME_DIRECTORY=https://127.0.0.1:9/directory
ENV
systemctl start neronet-gateway-standin.service
wait_until 10 "the stand-in listening on loopback 8449 and 8450" sh -c "ss -Hltnp | grep neronet-standin | grep -c '127.0.0.1:84[45]' | grep -qx 2"
ss -Hltnp | grep neronet-standin | awk '{print $4}' | grep -v '^127.0.0.1:' && die "the stand-in listens beyond loopback" || true
sp=$(pidof_unit neronet-gateway-standin.service)
[ "$(stat -c %U /proc/"$sp")" = neronet-standin ] || die "the stand-in does not run as neronet-standin"
grep -q '^CapBnd:[[:space:]]*0000000000000000' /proc/"$sp"/status || die "the stand-in has a capability bounding set"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$sp"/status || die "the stand-in: NoNewPrivileges not applied"
for other in neronet-gw neronet-relay neronet-router; do
	runuser -u $other -- ls $sd >/dev/null 2>&1 && die "$other can look into the state of the stand-in" || true
done
systemctl stop neronet-gateway-standin.service

step "the door: under its own user, sharing one directory with the node and nothing else"
dd=/run/neronet-gateway-door
[ "$(stat -c '%U %G %a' $dd)" = "neronet-door neronet-door 2770" ] || die "the shared directory: $(stat -c '%U %G %a' $dd)"
install -D -m 0644 /usr/share/neronet-gateway/node-door.conf /etc/systemd/system/neronet-gateway-node.service.d/door.conf
systemctl daemon-reload
systemctl restart neronet-gateway-node.service
wait_until 20 "the node with a door" active neronet-gateway-node.service
wait_until 15 "the node process to exec the binary" sh -c '[ "$(cat /proc/$(systemctl show -p MainPID --value neronet-gateway-node.service)/comm 2>/dev/null)" = sovereign-node ]'
sleep 3
active neronet-gateway-node.service || die "the node does not stay up with a door"
np=$(pidof_unit neronet-gateway-node.service)
grep -q "^Groups:.*\b$(getent group neronet-door | cut -d: -f3)\b" /proc/"$np"/status || die "the node is not in the group of the door"
systemctl start neronet-gateway-door.service
# No document has come from a control plane, so the list of pages is written here, by the node's user where the node can.
nsenter -t "$np" -m -- setpriv --reuid neronet-gw --regid neronet-gw --groups "$(getent group neronet-door | cut -d: -f3)" \
	sh -c "umask 077; echo '[]' >$dd/.new && chmod 0640 $dd/.new && mv $dd/.new $dd/pages.json" || die "the node cannot write the list of pages"
wait_until 20 "the socket of the door" test -S $dd/door.sock
[ "$(stat -c '%U %G %a' $dd/door.sock)" = "neronet-door neronet-door 660" ] || die "the socket: $(stat -c '%U %G %a' $dd/door.sock)"
dp=$(pidof_unit neronet-gateway-door.service)
[ "$(stat -c %U /proc/"$dp")" = neronet-door ] || die "the door does not run as neronet-door"
grep -q '^CapBnd:[[:space:]]*0000000000000000' /proc/"$dp"/status || die "the door has a capability bounding set"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$dp"/status || die "the door: NoNewPrivileges not applied"
ss -Hltnup | grep neronet-door && die "the door listens on the network" || true
for other in neronet-xray neronet-relay; do
	runuser -u $other -- ls $dd >/dev/null 2>&1 && die "$other can look into the shared directory" || true
done
runuser -u neronet-door -- ls /var/lib/neronet-gateway >/dev/null 2>&1 && die "the door can read the state of the node" || true
systemctl stop neronet-gateway-door.service

step "the entrance: under its own user on 443, and closed to everybody without a page"
rm -f /etc/systemd/system/neronet-gateway-node.service.d/door.conf
ed=/run/neronet-gateway-entrance
[ "$(stat -c '%U %G %a' $ed)" = "neronet-gw neronet-entrance 2750" ] || die "the directory of the entrance: $(stat -c '%U %G %a' $ed)"
install -D -m 0644 /usr/share/neronet-gateway/node-entrance.conf /etc/systemd/system/neronet-gateway-node.service.d/entrance.conf
systemctl daemon-reload
systemctl restart neronet-gateway-node.service
systemctl start neronet-gateway-entrance.service
wait_until 15 "the entrance on 443" sh -c "ss -Hltnp | grep neronet-entranc | grep -q ':443 '"
sleep 3
active neronet-gateway-node.service || die "the node does not stay up with an entrance"
[ ! -e $ed/node.sock ] || die "the node takes visitors without a page"
ep=$(pidof_unit neronet-gateway-entrance.service)
[ "$(stat -c %U /proc/"$ep")" = neronet-entrance ] || die "the entrance does not run as neronet-entrance"
grep -q '^CapBnd:[[:space:]]*0000000000000400' /proc/"$ep"/status || die "the entrance has more than the right to its port"
grep -q '^NoNewPrivs:[[:space:]]*1' /proc/"$ep"/status || die "the entrance: NoNewPrivileges not applied"
answer=$(openssl s_client -connect 127.0.0.1:443 -servername photos.example.org </dev/null 2>&1 || true)
case $answer in *"read 0 bytes"*) ;; *) die "a visitor got an answer: $answer" ;; esac
runuser -u neronet-entrance -- touch $ed/x 2>/dev/null && die "the entrance can put files where the node makes its socket" || true
for d in /var/lib/neronet-gateway /var/lib/neronet-gateway-door /run/neronet-gateway-door; do
	runuser -u neronet-entrance -- ls $d >/dev/null 2>&1 && die "the entrance can look into $d" || true
done
systemctl stop neronet-gateway-entrance.service
rm /etc/systemd/system/neronet-gateway-node.service.d/entrance.conf

step "NeroFS on this server: one command joins the two, and takes them apart"
useradd --system --user-group --no-create-home nerofs
# Stands in for the command of NeroFS: it writes down what it was asked, and tells the node like the server does.
cat >/usr/local/bin/nerofs <<'FAKE'
#!/bin/sh
echo "$*" >>/tmp/nerofs-asked
[ ! -e /tmp/nerofs-refuses ]
FAKE
chmod 0755 /usr/local/bin/nerofs
neronet-nerofs on
[ "$(cat /tmp/nerofs-asked)" = "alerts neronet on" ] || die "NeroFS was asked: $(cat /tmp/nerofs-asked)"
[ "$(stat -c '%U %G %a' /run/neronet)" = "neronet-gw nerofs 2750" ] || die "the directory: $(stat -c '%U %G %a' /run/neronet)"
[ "$(stat -c '%U %G %a' /run/neronet/storage.sock)" = "neronet-gw nerofs 660" ] || die "the socket: $(stat -c '%U %G %a' /run/neronet/storage.sock)"
runuser -u nerofs -- test -w /run/neronet/storage.sock || die "NeroFS may not write to the socket"
runuser -u nerofs -- touch /run/neronet/x 2>/dev/null && die "NeroFS can put files where the node makes its socket" || true
runuser -u neronet-xray -- ls /run/neronet >/dev/null 2>&1 && die "others can look into the directory" || true
np=$(pidof_unit neronet-gateway-node.service)
grep -q "^Groups:.*\b$(getent group nerofs | cut -d: -f3)\b" /proc/"$np"/status && die "the node is in the group of NeroFS" || true
neronet-nerofs status | grep -q '^on: ' || die "the status is not on"
# A NeroFS that does not turn it off goes on telling the node, so the node goes on listening.
touch /tmp/nerofs-refuses
neronet-nerofs off 2>/dev/null && die "off went on although NeroFS refused" || true
rm /tmp/nerofs-refuses
[ "$(pidof_unit neronet-gateway-node.service)" = "$np" ] || die "the refused off restarted the node"
neronet-nerofs status | grep -q '^on: ' || die "the refused off took something away"
# The node passes on what it heard with its next word to the console, so it is not restarted before that.
start=$(date +%s)
neronet-nerofs off
[ $(($(date +%s) - start)) -ge 15 ] || die "off restarted the node before it could tell the console"
neronet-nerofs status | grep -q '^off' || die "the status is not off"
[ ! -e /run/neronet/storage.sock ] || die "off left the socket"
neronet-nerofs on
# NeroFS is removed one day: the gateway has to start all the same.
userdel nerofs; groupdel nerofs 2>/dev/null || true
rm -rf /run/neronet
systemctl restart neronet-gateway-node.service
sleep 3
active neronet-gateway-node.service || die "the node does not start without NeroFS"
neronet-nerofs off
[ ! -e /etc/systemd/system/neronet-gateway-node.service.d/nerofs.conf ] || die "off left the setting"
wait_until 20 "the node without NeroFS" active neronet-gateway-node.service

step "the node unit stops cleanly"
systemctl stop neronet-gateway-node.service
active neronet-gateway-node.service && die "node still active" || true

step "exposure scores (lower is better)"
for u in neronet-gateway-node neronet-gateway-xray neronet-443-router neronet-gateway-relay neronet-gateway-door neronet-gateway-entrance; do
	printf '%s: ' "$u"; systemd-analyze security --no-pager "$u.service" 2>/dev/null | tail -1
done
echo "SYSTEMD TEST PASSED"
EOF

printf '\n== running under systemd\n'
pm rm -f -t 2 "$NAME" >/dev/null 2>&1 || true
timeout 300 env MSYS_NO_PATHCONV=1 "$ENGINE" run -d --name "$NAME" --privileged --systemd=always \
	-v "$(winpath "$DIST"):/pkg:ro" -v "$(winpath "$WORK"):/w:ro" -e DEB="$DEB" "$IMGTAG" >/dev/null
i=0
until pm exec "$NAME" systemctl is-system-running --wait >/dev/null 2>&1 || [ "$i" -ge 40 ]; do sleep 1; i=$((i + 1)); done
timeout 900 env MSYS_NO_PATHCONV=1 "$ENGINE" exec -e DEB="$DEB" "$NAME" sh /w/inner.sh
