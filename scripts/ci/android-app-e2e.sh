#!/bin/bash
# The Android app as a real NeroNet node, signed in against a real console, with a real peer (ADR 0040, Android
# addendum).
#
# Runs on a GitHub Actions ubuntu runner (a disposable virtual machine with KVM), never on a developer's computer.
# Phase "stack" starts PostgreSQL (a container), the console's Node backend and one mesh node as the peer, on the
# runner. Phase "app" runs inside the Android emulator's session (reactivecircus/android-emulator-runner): it
# installs the debug APK, signs the app in by code (approved through the console API as an administrator),
# brings its VPN up, reaches the peer's overlay echo (port 9999, mode byte 'E') by address and by name,
# disconnects and checks the VPN is gone. Phase "down" stops what "stack" started.
#
# The emulator puts the phone behind a NAT that gives every UDP flow a new source port, and the phone declares no
# address to the console (Android denies an app the list of its interfaces), so a mesh node used to drop its UDP
# packets ("from addresses no peer declares") and every connect spent the 8 s UDP wait before it fell back to the relay
# (24 s and 29 s from the command to connected in the first two green runs). Since ADR 0044 the app starts on every
# path, the peer learns the phone's NAT address from the handshake WireGuard authenticated, and the phone is on UDP at
# once; the stack still has a derp-v2 relay, listed by the console and allowed by the organisation, as a phone on a
# mobile network has in real life, and the console is behind a TLS front, as it is behind nginx.
#
# Usage: android-app-e2e.sh PHASE REPO_DIR [APK]
#
# What the app is made to do is done by the debug build's E2eActivity (clients/android/app/src/debug), started by
# adb, answering in a JSON file: it stands in for the person's taps, not for the app. The VPN permission is given
# with appops before the test, as the person would at the system's dialog. Everything else is the app's own code:
# the sign-in, the VpnService, the Go node.
#
# Every check prints PASS or FAIL; the script's exit status is the number of failures.
set -uo pipefail

PHASE=${1:?phase: stack, app or down}
REPO=${2:?repository}
APK=${3:-}
REPO=$(cd "$REPO" && pwd)

FAILED=0
step() { echo "== $*"; }
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; FAILED=$((FAILED + 1)); }
die() { echo "FATAL: $*"; exit 1; }

WORK=${RUNNER_TEMP:-/tmp}/neronet-e2e
mkdir -p "$WORK"
STATE_FILE=$WORK/state.env
PG_PORT=55432
API_PORT=8081
TLS_PORT=8444
RELAY_PORT=8443
# The administrator's API, in plain http on loopback (the driver); and the console as a node, an app and a relay see it.
CONSOLE=http://127.0.0.1:$API_PORT
HTTPS=https://127.0.0.1:$TLS_PORT
ECHO_PORT=9999
PEER_METRICS_PORT=9091
# A stock WireGuard gateway for the profile mode; the emulator reaches the runner at 10.0.2.2.
WG_PORT=51877
WG_ADDR=10.77.0.1
PKG=com.darknero.neronet

rand() {
  local h
  h=$(openssl rand -hex "$1")
  echo "::add-mask::$h" >&2
  echo "$h"
}

if [ -f "$STATE_FILE" ]; then
  # shellcheck disable=SC1090
  . "$STATE_FILE"
else
  PG_PASS=$(rand 16)
  ADMIN_PASS=$(rand 16)
  REG_TOKEN=$(rand 24)
fi
PIDS=${PIDS:-}
save_state() { (umask 077; declare -p PG_PASS ADMIN_PASS REG_TOKEN PIDS >"$STATE_FILE"); }

jget() {
  python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    sys.exit(1)
for k in sys.argv[1].split("."):
    d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else str(d).lower() if isinstance(d,bool) else d)' "$1"
}
driver() {
  CONSOLE=$CONSOLE ADMIN_PASS=$ADMIN_PASS WORK=$WORK node "$REPO/scripts/dev/scenarios/app-e2e.mjs" "$@"
}

# ---------------------------------------------------------------------------------------------------------
if [ "$PHASE" = stack ]; then
  step "PostgreSQL, the console backend and a mesh node as the peer"
  docker run -d --name nn-e2e-pg -e POSTGRES_USER=neronet -e "POSTGRES_PASSWORD=$PG_PASS" -e POSTGRES_DB=neronet_db \
    -p "127.0.0.1:$PG_PORT:5432" postgres:16-alpine >/dev/null || die "PostgreSQL did not start"
  for ((i = 0; i < 60; i++)); do
    docker exec nn-e2e-pg psql -U neronet -d neronet_db -c 'select 1' >/dev/null 2>&1 && break
    sleep 1
  done
  docker exec nn-e2e-pg psql -U neronet -d neronet_db -c 'select 1' >/dev/null 2>&1 || die "PostgreSQL does not answer"
  pass "PostgreSQL on 127.0.0.1:$PG_PORT"

  (cd "$REPO/console/backend" && npm ci --no-audit --no-fund >"$WORK/npm.log" 2>&1) || { tail -20 "$WORK/npm.log"; die "npm ci failed"; }
  export NODE_ENV=production HOST=127.0.0.1 PORT=$API_PORT
  export DATABASE_URL="postgresql://neronet:$PG_PASS@127.0.0.1:$PG_PORT/neronet_db"
  export POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=$PG_PORT POSTGRES_USER=neronet POSTGRES_PASSWORD=$PG_PASS POSTGRES_DB=neronet_db
  # No Valkey on this runner and none is configured: the address below has nobody listening, and the backend runs on
  # its in-memory state bus (the macOS and Windows runs do the same).
  export VALKEY_URL=redis://127.0.0.1:6399 VALKEY_HOST=127.0.0.1 VALKEY_PORT=6399
  SOVEREIGN_JWT_SECRET=$(rand 32)
  SOVEREIGN_REFRESH_SECRET=$(rand 32)
  SOVEREIGN_AUDIT_HMAC_SECRET=$(rand 32)
  SOVEREIGN_SHRED_KEK_SECRET=$(rand 32)
  export SOVEREIGN_JWT_SECRET SOVEREIGN_REFRESH_SECRET SOVEREIGN_AUDIT_HMAC_SECRET SOVEREIGN_SHRED_KEK_SECRET
  export SOVEREIGN_ADMIN_PASS=$ADMIN_PASS SOVEREIGN_REGISTRATION_TOKEN=$REG_TOKEN SOVEREIGN_MFA_MANDATORY=off
  # The installation allows organisations to use the relay; the organisation's own policy is set below.
  export SOVEREIGN_TRANSPORT_CEILING=udp,derp
  export SOVEREIGN_DATA_DIR="$WORK/backend-data" SOVEREIGN_CONTRACT_SCHEMA_DIR="$REPO/api/contract/v4" CORS_ORIGIN=$CONSOLE
  mkdir -p "$SOVEREIGN_DATA_DIR"
  (cd "$REPO/console/backend" && exec nohup node server.js </dev/null >"$WORK/backend.out" 2>"$WORK/backend.err") &
  PIDS="$PIDS $!"
  up=0
  for ((i = 0; i < 90; i++)); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$CONSOLE/api/health")" = 200 ]; then up=1; break; fi
    sleep 1
  done
  [ "$up" = 1 ] || { tail -30 "$WORK/backend.err"; die "the backend did not become healthy"; }
  pass "the console backend answers /api/health on $CONSOLE"

  # The run's own CA, and one certificate for the console front and the relay (the address is 127.0.0.1: the phone
  # reaches both through adb reverse, so its own 127.0.0.1 is the runner's).
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$WORK/ca.key" -out "$WORK/ca.crt" \
    -subj "/CN=neronet android e2e CA" -days 2 -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null || die "no CA"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$WORK/tls.key" -out "$WORK/tls.csr" -subj "/CN=127.0.0.1" 2>/dev/null || die "no key"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n' >"$WORK/tls.ext"
  openssl x509 -req -in "$WORK/tls.csr" -CA "$WORK/ca.crt" -CAkey "$WORK/ca.key" -CAcreateserial -out "$WORK/tls.crt" -days 2 -extfile "$WORK/tls.ext" 2>/dev/null || die "no certificate"
  (cd "$WORK" && exec nohup node "$REPO/scripts/ci/tls-proxy.mjs" "$WORK/tls.crt" "$WORK/tls.key" $TLS_PORT $API_PORT </dev/null >"$WORK/tls-proxy.out" 2>"$WORK/tls-proxy.err") &
  PIDS="$PIDS $!"
  for ((i = 0; i < 20; i++)); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 --cacert "$WORK/ca.crt" "$HTTPS/api/health")" = 200 ] && break
    sleep 1
  done
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 --cacert "$WORK/ca.crt" "$HTTPS/api/health")" = 200 ] || { cat "$WORK/tls-proxy.err"; die "the TLS front does not answer"; }
  pass "the console answers over https at $HTTPS with the run's CA"

  cred=$(driver relay "relay-a https://127.0.0.1:$RELAY_PORT/derp") || die "registering the relay failed: $cred"
  echo "::add-mask::$cred"
  (umask 077; echo "$cred" >"$WORK/relay.credential")
  (cd "$WORK" && exec env SOVEREIGN_RELAY_LISTEN_ADDR=127.0.0.1:$RELAY_PORT SOVEREIGN_RELAY_TLS_CERT="$WORK/tls.crt" SOVEREIGN_RELAY_TLS_KEY="$WORK/tls.key" \
    SOVEREIGN_RELAY_CREDENTIAL_FILE="$WORK/relay.credential" SOVEREIGN_RELAY_IDENTITY_FILE="$WORK/relay-identity" \
    SOVEREIGN_RELAY_ADMISSION_URL="$HTTPS/v4/control/relay/admission" SOVEREIGN_RELAY_CA_FILE="$WORK/ca.crt" \
    nohup "$REPO/bin/sovereign-derp-relay" </dev/null >"$WORK/relay.out" 2>"$WORK/relay.err") &
  PIDS="$PIDS $!"
  pass "a derp-v2 relay listed by the console and started on 127.0.0.1:$RELAY_PORT; transport policy $(driver transports '["udp","derp"]') effective"

  # The peer: a mesh node with the overlay echo, enrolled through the https console like the phone.
  (cd "$WORK" && exec env "SOVEREIGN_REGISTRATION_TOKEN=$REG_TOKEN" nohup "$REPO/bin/sovereign-node" -control-url "$HTTPS" -control-ca "$WORK/ca.crt" -dataplane netstack \
    -overlay-echo-port $ECHO_PORT -wg-listen-port 51899 -metrics-addr 127.0.0.1:$PEER_METRICS_PORT -identity "$WORK/peer.key" -socks-addr 127.0.0.1:1081 -http-addr 127.0.0.1:8088 \
    </dev/null >"$WORK/peer.out" 2>"$WORK/peer.err") &
  PIDS="$PIDS $!"
  pass "sovereign-node started as the peer (netstack, WireGuard on UDP 51899, overlay echo on $ECHO_PORT)"

  (cd "$REPO" && go build -o "$WORK/wgecho" ./scripts/ci/wgecho) || die "wgecho does not build"
  (cd "$WORK" && exec nohup "$WORK/wgecho" -endpoint 10.0.2.2:$WG_PORT -profile "$WORK/profile.conf" -echo-port $ECHO_PORT </dev/null >"$WORK/wgecho.out" 2>"$WORK/wgecho.err") &
  PIDS="$PIDS $!"
  for ((i = 0; i < 20; i++)); do [ -s "$WORK/profile.conf" ] && break; sleep 0.5; done
  [ -s "$WORK/profile.conf" ] || { cat "$WORK/wgecho.err"; die "the WireGuard gateway did not start"; }
  pass "a stock WireGuard gateway for the profile mode on UDP $WG_PORT"

  o=$(driver prepare) || die "prepare failed: $o"
  pass "a person turned on an authenticator ($(echo "$o" | jget person))"
  save_state
  echo
  if [ "$FAILED" -eq 0 ]; then echo "STACK UP"; else echo "$FAILED CHECK(S) FAILED"; fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------------------------------------
if [ "$PHASE" = down ]; then
  step "stop the stack"
  for p in $PIDS; do kill "$p" 2>/dev/null || true; done
  docker rm -f nn-e2e-pg >/dev/null 2>&1 || true
  exit 0
fi

[ "$PHASE" = app ] || die "unknown phase $PHASE"
[ -f "$STATE_FILE" ] || die "no state from the stack phase"
[ -f "$APK" ] || die "no APK at '$APK'"

# A crash of the native code leaves nothing in the log when Go or the C library has the signal blocked, so each process
# of the app may write a core file, and cleanup reads it.
CORE_DIR=/data/data/$PKG/files
CORE_PID=
# Every process the app has had. Functions run in subshells, so they are kept in a file.
APP_PIDS=$WORK/app-pids.txt
: >"$APP_PIDS"
allow_core() {
  local pid
  pid=$(adb shell pidof $PKG 2>/dev/null | tr -d '\r')
  [ -n "$pid" ] && ! grep -qx "$pid" "$APP_PIDS" || return 0
  echo "$pid" >>"$APP_PIDS"
  adb shell "/data/local/tmp/androidcore limit $pid" || true
}
read_core() {
  local core
  core=$(adb shell "ls $CORE_DIR/core.* 2>/dev/null" | tr -d '\r' | head -1)
  [ -n "$core" ] || { echo "no core file"; return 0; }
  adb exec-out "gzip -1 -c $core" | gunzip >"$WORK/core" || true
  ls -l "$WORK/core"
  command -v gdb >/dev/null || sudo apt-get install -yq gdb >/dev/null 2>&1 || true
  mkdir -p "$WORK/libs"
  unzip -qoj "$APK" 'lib/x86_64/*.so' -d "$WORK/libs"
  for f in /apex/com.android.runtime/lib64/bionic/libc.so /apex/com.android.art/lib64/libart.so /apex/com.android.art/lib64/libsigchain.so \
    /system/lib64/libhwui.so /system/lib64/libutils.so /apex/com.android.runtime/bin/linker64; do
    adb pull "$f" "$WORK/libs/" >/dev/null 2>&1 || true
  done
  LIBS="$WORK/libs" ANDROIDCORE="$WORK/androidcore" timeout 300 gdb -batch -c "$WORK/core" -x "$REPO/scripts/ci/android-core.py" 2>&1 | cut -c1-240
}

# The app must live in one process from the first command to the last. When it ends, the next command starts a new one and
# answers as if nothing had happened, so every answer can be right although the app crashed.
app_deaths() {
  local n cores
  n=$(sort -u "$APP_PIDS" | wc -l)
  cores=$(adb shell "ls $CORE_DIR/core.* 2>/dev/null" | tr -d '\r' | tr '\n' ' ')
  [ "$n" -le 1 ] || echo "the app has had $n processes: $(tr '\n' ' ' <"$APP_PIDS")"
  [ -z "$cores" ] || echo "core files: $cores"
  adb logcat -d 2>/dev/null | tr -d '\r' | grep -E "Process $PKG \(pid [0-9]+\) has died|Fatal signal .*$PKG" | head -5
}

# One thing done by the app, as JSON: starts the debug activity, then waits for the file it writes.
e2e() { # action [key value]...
  local action=$1 args="" out i
  shift
  while [ $# -gt 1 ]; do
    args="$args --es $1 '$2'"
    shift 2
  done
  adb shell "run-as $PKG rm -f files/e2e/$action.json" >/dev/null 2>&1 || true
  adb shell "am start -W -n $PKG/.debug.E2eActivity --es action $action $args" >/dev/null 2>&1 || return 1
  allow_core
  for ((i = 0; i < ${E2E_WAIT:-240}; i++)); do
    out=$(adb shell "run-as $PKG cat files/e2e/$action.json" 2>/dev/null | tr -d '\r')
    if [ -n "$out" ] && echo "$out" | jget ok >/dev/null 2>&1; then
      echo "$out"
      return 0
    fi
    sleep 1
  done
  return 1
}
vpn_count() { e2e vpn_networks | jget count; }
# Android takes the network of a VPN away some time after its interface is closed.
no_vpn() {
  local i
  for ((i = 0; i < 20; i++)); do
    [ "$(vpn_count)" = 0 ] && return 0
    sleep 1
  done
  return 1
}
overlay_up() { adb shell ip -o -4 addr 2>/dev/null | tr -d '\r' | grep -c 'inet 100\.'; }
# How long after a start the app's sockets went beside the VPN: none may still do after 3 s, and -1 is never.
routed_soon() {
  local ms
  ms=$(echo "$1" | jget routed_ms)
  [ "${ms:--1}" -ge 0 ] && [ "$ms" -le 3000 ]
}

peer_probe() { # target text -> 0 when the peer echoed the text back
  local out
  out=$(e2e probe target "$1" port $ECHO_PORT text "$2") || return 1
  [ "$(echo "$out" | jget ok)" = true ] && [ "$(echo "$out" | jget echo)" = "$2" ] && return 0
  echo "  no echo of '$2' at $(date -u +%T): $out" >&2
  adb shell "ip -o addr | grep tun; ip rule | grep tun; ip route show table all | grep tun" | tr -d '\r' | sed 's/^/    /' >&2
  return 1
}

cleanup() {
  local rc=$?
  step "logs"
  adb logcat -d -v time 2>/dev/null | grep -E 'GoLog|SOVEREIGN-NODE|NeroNet|neronet|VpnService|Vpn' >"$WORK/logcat.txt" || true
  adb logcat -d -v time 2>/dev/null | grep -B 120 -A 5 "Process $PKG (pid [0-9]*) has died" >"$WORK/died.txt" || true
  adb shell dumpsys connectivity 2>/dev/null | grep -iE 'vpn|tun' | head -40 >"$WORK/dumpsys-vpn.txt" || true
  if [ "$rc" -ne 0 ] || [ "$FAILED" -ne 0 ]; then
    echo "---- logcat (Go node and VPN)"; tail -80 "$WORK/logcat.txt"
    echo "---- logcat (the app's process ended: everything around it)"; cat "$WORK/died.txt"
    echo "---- where the native code crashed"; read_core
    echo "---- the first connection, as the phone and the peer saw it"
    grep GoLog "$WORK/logcat.txt" | grep -vE 'Routine|s_gl' | head -80
    grep -vE 'Routine' "$WORK/peer.err" | sed -n '/applied: 1 peer(s)/,$p' | head -60
    if [ -f "$WORK/dumpsys-netd.txt" ]; then
      echo "---- Android's interfaces, routes and rules before the restart that failed"; tail -150 "$WORK/ip-monitor.txt"
      echo "---- and what it asked of netd"; grep -E 'network|interface|tun|socketDestroy|^20' "$WORK/dumpsys-netd.txt" | tail -120
    fi
    echo "---- when Android moved the app into the VPN"; grep NeroNetE2e "$WORK/logcat.txt" | tail -60
    echo "---- every VPN interface of the run, as Android and the WireGuard gateway saw it"
    grep -E ' [DI]/Vpn(Jni)? ' "$WORK/logcat.txt" | grep -v 'state=CONNECTING' | tail -150
    grep -vE 'Routine|keepalive' "$WORK/wgecho.out" | tail -100
    for f in wgecho.err backend.err peer.err relay.err relay.out tls-proxy.err; do echo "---- $f"; tail -30 "$WORK/$f" 2>/dev/null; done
  fi
}
trap cleanup EXIT

step "the emulator"
adb wait-for-device
for ((i = 0; i < 120; i++)); do
  [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break
  sleep 2
done
echo "Android $(adb shell getprop ro.build.version.release | tr -d '\r') (API $(adb shell getprop ro.build.version.sdk | tr -d '\r')), $(adb shell getprop ro.product.cpu.abi | tr -d '\r')"
adb shell input keyevent 82 >/dev/null 2>&1 || true
(cd "$REPO" && CGO_ENABLED=0 go build -o "$WORK/androidcore" ./scripts/ci/androidcore) || die "androidcore does not build"
adb root >/dev/null 2>&1; sleep 3; adb wait-for-device
adb push "$WORK/androidcore" /data/local/tmp/androidcore >/dev/null && adb shell "echo $CORE_DIR/core.%p > /proc/sys/kernel/core_pattern" || true
echo "core files go to $(adb shell cat /proc/sys/kernel/core_pattern | tr -d '\r')"
# The phone reaches the console's TLS front and the relay on the runner through adb: its own 127.0.0.1 is the runner's.
adb reverse tcp:$TLS_PORT tcp:$TLS_PORT >/dev/null || die "adb reverse failed"
adb reverse tcp:$RELAY_PORT tcp:$RELAY_PORT >/dev/null || die "adb reverse failed"

step "install the debug APK and give the VPN permission"
adb install -r "$APK" >/dev/null 2>&1 || adb install -r "$APK" || die "install failed"
adb shell appops set $PKG ACTIVATE_VPN allow >/dev/null 2>&1 || adb shell cmd appops set $PKG ACTIVATE_VPN allow || true
echo "appops ACTIVATE_VPN: $(adb shell appops get $PKG ACTIVATE_VPN 2>&1 | tr -d '\r' | head -1)"
# The run's CA, for the debug build to trust (it reads files/e2e-ca.pem only when it is debuggable): the console and the
# relay are signed by it.
adb shell "run-as $PKG sh -c 'mkdir -p files && cat > files/e2e-ca.pem'" <"$WORK/ca.crt" || die "could not give the CA to the app"
if [ "$(vpn_count)" = 0 ]; then pass "no VPN on the phone before the test"; else fail "a VPN is already up before the test"; fi

step "sign in by code, approved through the console API"
o=$(e2e signin console "$HTTPS") || die "the sign-in did not answer"
CODE=$(echo "$o" | jget user_code)
[ -n "$CODE" ] || die "no user code in the sign-in answer: $o"
pass "the app asked the console for a code and shows it ($CODE); the approval page is $(echo "$o" | jget verify_url | sed 's/code=.*/code=.../')"
driver approve "$CODE" || die "approve failed"
o=$(e2e wait_signed_in) || die "wait_signed_in did not answer"
NODE_ID=$(echo "$o" | jget node_id)
OVERLAY=$(echo "$o" | jget overlay)
if [ -n "$NODE_ID" ] && [ -n "$OVERLAY" ]; then pass "signed in and joined as $NODE_ID with the mesh address $OVERLAY"; else die "sign-in did not end with the app joined: $o"; fi

step "wait for the peer to be in the console"
PEER_ADDR=
PEER_NAME=
for ((i = 0; i < 90; i++)); do
  line=$(driver peers "$NODE_ID" 2>/dev/null | head -1)
  if [ -n "$line" ]; then
    PEER_ADDR=$(echo "$line" | awk '{print $2}')
    PEER_NAME=$(echo "$line" | awk '{print $3}')
    break
  fi
  sleep 1
done
[ -n "$PEER_ADDR" ] || die "the peer never registered"
LABEL=$(echo "$PEER_NAME" | tr '[:upper:]' '[:lower:]')
pass "the peer is $PEER_NAME at $PEER_ADDR"

step "wait until the peer has the phone in its netmap"
# A device that has just joined is unknown to its peers until their next heartbeat applies a netmap that holds it, and
# until then no handshake can complete on any path. The connect below is timed from the moment the peer knows the phone,
# so that the time is the connect's and not the heartbeat's.
known=0
for ((i = 0; i < 120; i += 2)); do
  if grep -q 'applied: 1 peer(s)' "$WORK/peer.err" 2>/dev/null; then known=1; break; fi
  sleep 2
done
if [ "$known" = 1 ]; then pass "the peer applied a netmap with the phone ${i} s after the phone was listed: $(grep 'applied: 1 peer(s)' "$WORK/peer.err" | head -1 | sed 's/^[^[]*//' | cut -c1-80)"; else fail "the peer never applied a netmap with the phone in 120 s"; fi

step "bring the VPN up"
T0=$(date +%s%N)
o=$(e2e connect) || die "connect did not answer"
T_CONNECT_MS=$((($(date +%s%N) - T0) / 1000000))
echo "connect: $o"
echo "time from the command to connected (the activity is started and its answer polled once a second): ${T_CONNECT_MS} ms"
if [ "$(echo "$o" | jget phase)" = CONNECTED ]; then
  pass "the node is connected (method $(echo "$o" | jget method), nobody-answered-yet flag $(echo "$o" | jget unverified))"
else
  fail "the node did not connect: $o"
  die "cannot go on without a tunnel"
fi
# The phone declares no address and sits behind the emulator's NAT; the peer is reachable from it. The first handshake
# is raced over UDP and the relay, and UDP answers because the peer learns the phone's translated address.
if [ "$(echo "$o" | jget method)" = UDP ] && [ "$(echo "$o" | jget unverified)" = false ]; then
  pass "a peer answered over UDP, learned behind the NAT, ${T_CONNECT_MS} ms after the command (it was 24 to 29 s on the relay)"
else
  fail "expected UDP with a peer that answered, got: $o"
fi
if [ "$T_CONNECT_MS" -lt 8000 ]; then pass "no 8 s UDP wait: connected in ${T_CONNECT_MS} ms"; else fail "connect took ${T_CONNECT_MS} ms"; fi
if grep -q 'learned udp path for peer' "$WORK/peer.err"; then
  pass "the peer logged learning the phone's address: $(grep 'learned udp path for peer' "$WORK/peer.err" | head -1 | sed 's/^[^[]*//')"
else
  fail "the peer never logged a learned path"
fi
ct=
for ((i = 0; i < 60; i += 2)); do
  ct=$(driver transport-of "$NODE_ID" 2>/dev/null | jget method)
  [ "$ct" = udp ] && break
  sleep 2
done
if [ "$ct" = udp ]; then pass "the console API shows the app's own method: udp"; else fail "the console shows method '$ct' for the app, not udp"; fi
if [ "$(vpn_count)" = 1 ]; then pass "Android lists one VPN network"; else fail "VPN networks: $(vpn_count)"; fi
if [ "$(overlay_up)" -ge 1 ]; then
  pass "the interface carries the mesh address: $(adb shell ip -o -4 addr | tr -d '\r' | grep 'inet 100\.' | awk '{print $2, $4}' | tr '\n' ' ')"
else
  fail "no interface with a mesh address: $(adb shell ip -o -4 addr | tr -d '\r' | head -5)"
fi
adb shell ip route 2>/dev/null | tr -d '\r' | grep -E '^100\.' | sed 's/^/  route: /'

step "the peer by its overlay address"
ok=0
for ((i = 0; i < 60; i += 3)); do
  peer_probe "$PEER_ADDR" hello-first && ok=1 && break
  sleep 3
done
if peer_probe "$PEER_ADDR" hello-address; then pass "real TCP to $PEER_ADDR:$ECHO_PORT through the app's VPN, echoed back (first tries ok=$ok)"; else fail "the peer is not reachable by address"; fi

step "the key exchange of the tunnel, as the peer counts it"
kx=$(curl -s --max-time 5 "http://127.0.0.1:$PEER_METRICS_PORT/metrics" | grep '^sovereign_node_tunnel_sessions' | tr '\n' ' ')
if [[ $kx == *'"hybrid"} 1 '* && $kx == *'"classical"} 0 '* ]]; then pass "the phone's tunnel is hybrid, X25519 with ML-KEM-768: $kx"; else fail "the phone's tunnel is not hybrid only: '$kx'"; fi

step "the peer by name (the node answers mesh names inside the interface)"
o=$(e2e resolve name "$LABEL.mesh") || o=
echo "resolve $LABEL.mesh: $o"
if echo " $(echo "$o" | jget addresses) " | grep -q " $PEER_ADDR "; then pass "$LABEL.mesh resolves to $PEER_ADDR with the system's own resolver"; else fail "$LABEL.mesh did not resolve to $PEER_ADDR"; fi
if peer_probe "$LABEL.mesh" hello-name; then pass "real TCP to $LABEL.mesh:$ECHO_PORT, by name"; else fail "echo by name"; fi
o=$(e2e resolve name ghost.mesh) || o=
if [ "$(echo "$o" | jget ok)" = false ]; then pass "an unknown mesh name does not resolve"; else fail "an unknown mesh name resolved: $o"; fi
o=$(e2e resolve name example.com) || o=
echo "resolve example.com: $o"
if [ "$(echo "$o" | jget ok)" = true ]; then pass "a name outside the mesh still resolves (through the VPN's resolver, on to the network's)"; else fail "a name outside the mesh did not resolve: $o"; fi

step "the node says where it is"
o=$(e2e status) || o=
if [ "$(echo "$o" | jget phase)" = CONNECTED ]; then pass "status: connected, method $(echo "$o" | jget method)"; else fail "status: $o"; fi

step "disconnect, and the VPN is gone"
o=$(e2e disconnect) || o=
if [ "$(echo "$o" | jget phase)" = DISCONNECTED ]; then pass "the node is disconnected"; else fail "disconnect: $o"; fi
gone=0
for ((i = 0; i < 20; i++)); do
  [ "$(vpn_count)" = 0 ] && [ "$(overlay_up)" -eq 0 ] && { gone=1; break; }
  sleep 1
done
if [ "$gone" = 1 ]; then pass "no VPN network and no mesh address on the phone"; else fail "the VPN is still there: networks $(vpn_count), interface addresses $(overlay_up)"; fi
if peer_probe "$PEER_ADDR" after-disconnect; then fail "the peer is still reachable after the VPN was taken down"; else pass "the peer is no longer reachable"; fi

step "connect again (the same installation, no new sign-in)"
o=$(e2e connect) || o=
if [ "$(echo "$o" | jget phase)" = CONNECTED ] && routed_soon "$o"; then pass "connected again (method $(echo "$o" | jget method))"; else fail "second connect: $o"; fi
ok=0
for ((i = 0; i < 60; i += 3)); do
  peer_probe "$PEER_ADDR" second-time && ok=1 && break
  sleep 3
done
[ "$ok" = 1 ] && pass "the peer answers again" || fail "the peer does not answer after the second connect"
o=$(e2e disconnect) || o=
[ "$(echo "$o" | jget phase)" = DISCONNECTED ] && no_vpn && pass "disconnected again, no VPN left" || fail "second disconnect: $o"

step "an imported WireGuard profile, in the process that ran the node"
adb shell "run-as $PKG sh -c 'cat > files/e2e/profile.conf'" <"$WORK/profile.conf" || die "could not give the profile to the app"
o=$(e2e profile_up) || o=
if [ "$(echo "$o" | jget ok)" = true ] && routed_soon "$o"; then pass "the profile is up: $o"; else fail "the profile did not come up: $o"; fi
if peer_probe "$WG_ADDR" hello-profile; then pass "real TCP to $WG_ADDR:$ECHO_PORT through the profile, echoed back"; else fail "nothing answers through the profile"; fi
o=$(e2e profile_status) || o=
if [ "$(echo "$o" | jget rx)" -gt 0 ] && [ "$(echo "$o" | jget tx)" -gt 0 ] && [ "$(echo "$o" | jget handshake)" -gt 0 ]; then
  pass "the app shows the profile's traffic and handshake: $o"
else
  fail "the profile's counters: $o"
fi
o=$(e2e connect) || o=
[ "$(echo "$o" | jget phase)" = CONNECTED ] && routed_soon "$o" || fail "the node did not connect while a profile was up: $o"
o=$(e2e profile_status) || o=
if [ "$(echo "$o" | jget connected)" = false ] && [ "$(vpn_count)" = 1 ]; then pass "the node took over: the profile is down and there is one VPN"; else fail "the profile when the node took over: $o"; fi
if peer_probe "$PEER_ADDR" hello-node; then pass "and the node's peer answers"; else fail "the node's peer does not answer after the profile"; fi
o=$(e2e profile_up) || o=
[ "$(echo "$o" | jget ok)" = true ] && routed_soon "$o" || fail "the profile did not come up while the node was: $o"
o=$(e2e status) || o=
if [ "$(echo "$o" | jget phase)" = DISCONNECTED ] && peer_probe "$WG_ADDR" hello-again; then pass "the profile took over: the node is down and the gateway answers"; else fail "the node when the profile took over: $o"; fi
o=$(e2e profile_down) || o=
if [ "$(echo "$o" | jget ok)" = true ] && no_vpn; then pass "the profile is down, no VPN left"; else fail "the profile did not go down: $o"; fi
if peer_probe "$WG_ADDR" after-profile; then fail "the gateway still answers after the profile was taken down"; else pass "the gateway is no longer reachable"; fi

step "a profile started again at once, a gateway with an unknown name, and both at the same moment"
o=$(e2e profile_up) || o=
# What Android does to its interfaces, routes and rules meanwhile, for a run that fails.
adb shell "ip -ts monitor address link route rule" >"$WORK/ip-monitor.txt" 2>&1 &
MONITOR=$!
rounds=${PROFILE_RESTARTS:-10}
for ((n = 1; n <= rounds; n++)); do
  o=$(e2e profile_restart) || o=
  [ "$(echo "$o" | jget ok)" = true ] && routed_soon "$o" && peer_probe "$WG_ADDR" "after-restart-$n" && continue
  { adb shell date "+%F-%T"; adb shell dumpsys netd; } >"$WORK/dumpsys-netd.txt" 2>&1 || true
  break
done
kill "$MONITOR" 2>/dev/null || true
if [ "$n" -gt "$rounds" ]; then pass "$rounds times five times off and on with nothing in between, and the gateway answers"; else fail "off and on at once, round $n of $rounds: $o"; fi
o=$(e2e profile_unknown_name) || o=
if [ "$(echo "$o" | jget ok)" = true ] && [ "$(echo "$o" | jget without_vpn)" = 0 ] && routed_soon "$o" && peer_probe "$WG_ADDR" after-unknown; then
  pass "the VPN that was up stayed while the name was looked up, and the retry works: $o"
else
  fail "an unknown name while a profile is up: $o"
fi
o=$(e2e profile_down) || o=
no_vpn || fail "a VPN is left"
o=$(e2e profile_unknown_name) || o=
if [ "$(echo "$o" | jget ok)" = true ] && routed_soon "$o" && peer_probe "$WG_ADDR" after-retry; then pass "an unknown name with nothing up, then the retry: $o"; else fail "the retry after an unknown name: $o"; fi
o=$(e2e profile_down) || o=
no_vpn || fail "a VPN is left"
o=$(e2e node_during_lookup) || o=
if [ "$(echo "$o" | jget ok)" = true ] && [ "$(echo "$o" | jget node)" = true ] && [ "$(vpn_count)" = 1 ] && peer_probe "$PEER_ADDR" during-lookup; then
  pass "a node started while a profile looks up its gateway stays: $o"
else
  fail "a node started while a profile looks up its gateway: $o"
fi
o=$(e2e disconnect) || o=
no_vpn || fail "a VPN is left"
o=$(e2e node_during_failed_switch) || o=
if [ "$(echo "$o" | jget ok)" = true ] && [ "$(echo "$o" | jget node)" = true ] && [ "$(echo "$o" | jget profile)" = false ] && [ "$(vpn_count)" = 1 ] && peer_probe "$PEER_ADDR" failed-switch; then
  pass "a node started during a switch that fails: no profile is shown as connected: $o"
else
  fail "a node started during a switch that fails: $o"
fi
o=$(e2e disconnect) || o=
no_vpn || fail "a VPN is left"
o=$(e2e profile_during_node_start) || o=
if [ "$(echo "$o" | jget ok)" = true ] && [ "$(echo "$o" | jget node)" = false ] && [ "$(echo "$o" | jget profile)" = true ] && [ "$(vpn_count)" = 1 ] && peer_probe "$WG_ADDR" during-node-start; then
  pass "a profile that takes over while the node starts stays: $o"
else
  fail "a profile that takes over while the node starts: $o"
fi
o=$(e2e profile_down) || o=
o=$(e2e disconnect) || o=
no_vpn || fail "a VPN is left"
for first in node profile node profile; do
  o=$(e2e both first $first) || o=
  n=$(echo "$o" | jget node) p=$(echo "$o" | jget profile)
  [ "$n" = true ] && target=$PEER_ADDR || target=$WG_ADDR
  if [ "$n" != "$p" ] && [ "$(vpn_count)" = 1 ] && peer_probe "$target" "both-$first"; then pass "$first first: one is left and answers: $o"; else fail "$first first: $o"; fi
  o=$(e2e profile_down) || o=
  o=$(e2e disconnect) || o=
  no_vpn || fail "a VPN is left"
done

step "ten more connections of the node and of the profile in the same process"
# A crash of the native code ends the process without a word from Go, and shows only as a new process id.
PID0=$(adb shell pidof $PKG | tr -d '\r')
cycles=0
for ((n = 1; n <= 10; n++)); do
  o=$(e2e connect) || o=
  [ "$(echo "$o" | jget phase)" = CONNECTED ] && routed_soon "$o" || break
  peer_probe "$PEER_ADDR" "cycle-$n" || break
  o=$(e2e disconnect) || o=
  [ "$(echo "$o" | jget phase)" = DISCONNECTED ] || break
  o=$(e2e profile_up) || o=
  [ "$(echo "$o" | jget ok)" = true ] && routed_soon "$o" || break
  echo "  cycle $n: $o"
  peer_probe "$WG_ADDR" "cycle-$n" || break
  o=$(e2e profile_down) || o=
  [ "$(echo "$o" | jget ok)" = true ] || break
  [ "$(adb shell pidof $PKG | tr -d '\r')" = "$PID0" ] || break
  cycles=$n
done
if [ "$cycles" = 10 ]; then pass "ten connections and disconnections of each, one process ($PID0)"; else fail "cycle $((cycles + 1)) of 10 failed; the process was $PID0 and is $(adb shell pidof $PKG | tr -d '\r'): $o"; fi

step "one Go runtime, one process"
libs=$(adb shell "grep -oE 'lib(wg-go|wg|gojni)\.so' /proc/$PID0/maps" | tr -d '\r' | sort -u | tr '\n' ' ')
if [ "$libs" = "libgojni.so " ] && ! unzip -l "$APK" | grep -q libwg; then
  pass "the process holds one Go library, and the APK has no other"
else
  fail "native libraries in the process: $libs; in the APK: $(unzip -l "$APK" | grep libwg)"
fi
dead=$(app_deaths)
if [ -z "$dead" ]; then pass "the app never crashed or restarted"; else fail "the app ended during the test: $dead"; fi

# Last, because it ends the app: what the line above looks for is really there after a crash.
if [ "$FAILED" -eq 0 ]; then
  step "the check itself: a crash of the app is noticed"
  adb shell "kill -SEGV $PID0"
  sleep 5
  o=$(e2e status) || o=
  dead=$(app_deaths)
  if echo "$dead" | grep -q processes && echo "$dead" | grep -q 'core\.'; then
    pass "the app answers again after a crash (phase $(echo "$o" | jget phase)), and the check reports it: $(echo "$dead" | tr '\n' ';')"
  else
    fail "a crash went unnoticed: '$dead', answer: $o"
  fi
fi

echo
if [ "$FAILED" -eq 0 ]; then echo "ALL CHECKS PASSED"; else echo "$FAILED CHECK(S) FAILED"; fi
exit "$FAILED"
