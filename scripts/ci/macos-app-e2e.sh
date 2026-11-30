#!/bin/bash
# The macOS app signed in against a real console, with a real peer (ADR 0040, macOS addendum).
#
# Runs on a GitHub Actions macos runner (a disposable virtual machine, with passwordless sudo), never on a
# developer's computer: it starts a PostgreSQL cluster, the console's Node backend (no Valkey: the backend
# falls back to its in-memory bus, checked below), one mesh node as the peer, installs the app's launchd
# daemon, signs it in by code, brings the utun tunnel up, reaches the peer by address and by name, proves
# the pf kill switch with a probe from an ordinary process, and removes all of it again.
#
# Usage: macos-app-e2e.sh BIN_DIR REPO_DIR [PHASE]     (BIN_DIR holds neronet-appd, neronet-appctl, sovereign-node)
#
# PHASE is all (the default), or setup, kill, end, cleanup, run one after the other as separate workflow steps:
# while the kill switch is armed the runner cannot send its log to GitHub, so the steps before it are complete
# in the log, and the state (secrets, process ids, the peer's address) is passed on in a file of the work directory.
#
# Steps, each of which fails the script:
#   1. PostgreSQL and the backend come up; a person with an authenticator exists
#   2. the daemon is installed (neronet-appd install) and answers signed out; a second local user is refused
#   3. a sign-in by code is approved through the console API; the tunnel comes up on a real utun
#   4. the peer is reached by overlay address and by name (/etc/resolver); an unknown name is not resolved
#   5. kill switch: with it off the probe's packets leave the network card (so the probe is real); in
#      lockdown none does while the tunnel still works; a restart of the daemon keeps it armed; off again
#      restores pf exactly (disabled, no anchor, no token)
#   6. disconnect and uninstall leave nothing: no plist, job, utun, resolver file, pf anchor or token, socket,
#      program, group
set -uo pipefail

BIN=${1:?bin directory}
REPO=${2:?repository}
PHASE=${3:-all}
BIN=$(cd "$BIN" && pwd)
REPO=$(cd "$REPO" && pwd)

FAILED=0
step() { echo "== $*"; }
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; FAILED=$((FAILED + 1)); }
die() { echo "FATAL: $*"; exit 1; }

WORK=${RUNNER_TEMP:-/tmp}/neronet-e2e
if [ "$PHASE" = all ] || [ "$PHASE" = setup ]; then rm -rf "$WORK"; fi
mkdir -p "$WORK"
STATE_FILE=$WORK/state.env
want() { [ "$PHASE" = all ] || [ "$PHASE" = "$1" ]; }
PG_PORT=55432
API_PORT=8081
CONSOLE=http://127.0.0.1:$API_PORT
ECHO_PORT=9999
LEAK_IP=198.51.100.7 # TEST-NET-2: nobody answers there; what matters is whether a packet leaves
ANCHOR=com.apple/100.neronet-app
STATE_DIR="/Library/Application Support/NeroNet/app"
SOCKET="/Library/Application Support/NeroNet/run/$(id -u)/core.sock"

rand() {
  local h
  h=$(openssl rand -hex "$1")
  echo "::add-mask::$h" >&2
  echo "$h"
}
PIDS=()
PG_BIN=
BEFORE_PF=
NODE_ID=
PEER_ADDR=
PEER_NAME=
LABEL=
if [ -f "$STATE_FILE" ]; then
  # shellcheck disable=SC1090
  . "$STATE_FILE"
else
  PG_PASS=$(rand 16)
  ADMIN_PASS=$(rand 16)
  REG_TOKEN=$(rand 24)
fi
save_state() {
  (umask 077; declare -p PG_PASS ADMIN_PASS REG_TOKEN PG_BIN BEFORE_PF NODE_ID PEER_ADDR PEER_NAME LABEL PIDS FAILED >"$STATE_FILE")
}

ctl() { "$BIN/neronet-appctl" -socket "$SOCKET" -service-uid 0 "$@"; }
jget() { python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    sys.exit(1)
for k in sys.argv[1].split("."):
    d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else d)' "$1"; }
cstate() { ctl state 2>/dev/null | jget "state.$1"; }
wait_phase() {
  local want=$1 secs=$2 i
  for ((i = 0; i < secs; i++)); do
    [ "$(cstate phase)" = "$want" ] && return 0
    sleep 1
  done
  return 1
}
driver() {
  CONSOLE=$CONSOLE ADMIN_PASS=$ADMIN_PASS WORK=$WORK node "$REPO/scripts/dev/scenarios/app-e2e.mjs" "$@"
}
peer_echo() { # target text -> 0 when the peer echoed the text back
  local out
  out=$("$BIN/neronet-appctl" echo direct "$1" "$2" 2>&1) || return 1
  [ "$out" = "$2" ]
}

# What is on the machine of the app, one word per thing; empty when nothing is.
leftovers() {
  local left=()
  [ -e /Library/LaunchDaemons/com.neronet.app.plist ] && left+=(plist)
  sudo launchctl print system/com.neronet.app >/dev/null 2>&1 && left+=(job)
  ifconfig utun233 >/dev/null 2>&1 && left+=(utun)
  ifconfig lo0 | grep -q 'inet 100\.100\.100\.100' && left+=(lo0-alias)
  { [ -e /etc/resolver/mesh ] || [ -e /etc/resolver/neronet ]; } && left+=(resolver-file)
  [ -n "$(sudo /sbin/pfctl -a "$ANCHOR" -sr 2>/dev/null | grep -v ALTQ)" ] && left+=(pf-anchor)
  [ -e "$STATE_DIR/pf-token" ] && left+=(pf-token)
  [ -e "$SOCKET" ] && left+=(socket)
  [ -e /usr/local/libexec/neronet-app ] && left+=(program)
  dscl . -read /Groups/_neronetapp >/dev/null 2>&1 && left+=(group)
  [ -e /var/log/neronet-app.log ] && left+=(log)
  echo "${left[*]:-}"
}
pf_status() { sudo /sbin/pfctl -si 2>/dev/null | sed -n 's/^Status: \([A-Za-z]*\).*/\1/p'; }
anchor_rules() { sudo /sbin/pfctl -a "$ANCHOR" -sr 2>/dev/null | grep -v ALTQ || true; }

PROG=/usr/local/libexec/neronet-app/neronet-appd
IFACE=$(route -n get default | awk '/interface:/{print $2}')
SRC=$(ipconfig getifaddr "$IFACE")
echo "network card $IFACE, address $SRC"

# An ordinary process (never the service, never root) sends to an address outside the machine. The card is
# captured with tcpdump for the same time and the packets that left it for the probe address are counted: only
# outbound packets, source the runner's address, destination the probe's.
cat >"$WORK/probe.py" <<'PY'
import socket, sys, time
leak = sys.argv[1]
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
for _ in range(5):
    try:
        u.sendto(b"\x01\x02\x03", (leak, 9))
    except OSError as e:
        print("udp refused:", e)
    time.sleep(0.1)
t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
t.settimeout(3)
try:
    t.connect((leak, 80))
    print("tcp connected")
except OSError as e:
    print("tcp:", e)
PY
LEAK_COUNT=0
capture() {
  : >"$WORK/cap.txt"
  sudo tcpdump -n -l -U -i "$IFACE" "src host $SRC and dst host $LEAK_IP" >"$WORK/cap.txt" 2>/dev/null &
  local tp=$!
  sleep 2
  python3 "$WORK/probe.py" "$LEAK_IP" 2>&1 | sed 's/^/  probe: /'
  sleep 2
  sudo kill "$tp" 2>/dev/null
  wait "$tp" 2>/dev/null
  LEAK_COUNT=$(grep -c "> $LEAK_IP\." "$WORK/cap.txt" || true)
  head -3 "$WORK/cap.txt" | sed 's/^/  capture: /'
}

# The kill switch cuts the runner's own connection to GitHub while it is armed, which is the point of the test and
# also a way to lose the job: a script that hangs with it armed cannot be cancelled or logged. The guard empties
# our anchor after a time whatever the script is doing (and says so in the log); it is stopped when the switch is
# turned off normally. It does not hide a failure: a check that needed the switch armed afterwards fails.
GUARD=
guard_start() {
  guard_stop
  (
    sleep "$1"
    sudo /sbin/pfctl -a "$ANCHOR" -F all >/dev/null 2>&1
    echo "GUARD: the kill switch was still armed after $1 s; our anchor was emptied" >>"$WORK/guard.txt"
  ) &
  GUARD=$!
}
guard_stop() { [ -n "$GUARD" ] && kill "$GUARD" 2>/dev/null; GUARD=; }

cleanup() {
  local rc=$?
  guard_stop
  step "cleanup"
  sudo /usr/local/libexec/neronet-app/neronet-appd uninstall -purge-state >/dev/null 2>&1 || true
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  if [ -x "$PG_BIN/pg_ctl" ]; then "$PG_BIN/pg_ctl" -D "$WORK/pgdata" -m immediate stop >/dev/null 2>&1 || true; fi
  sudo dscl . -delete /Users/neronetother >/dev/null 2>&1 || true
  if [ "$rc" -ne 0 ] || [ "$FAILED" -ne 0 ]; then
    cat "$WORK/guard.txt" 2>/dev/null
    for f in backend.out backend.err peer.err; do echo "---- $f"; tail -40 "$WORK/$f" 2>/dev/null; done
    echo "---- daemon log"; sudo tail -60 /var/log/neronet-app.log 2>/dev/null
  fi
}
if [ "$PHASE" = all ] || [ "$PHASE" = cleanup ]; then trap cleanup EXIT; fi
if [ "$PHASE" != all ] && [ "$PHASE" != setup ] && [ ! -f "$STATE_FILE" ]; then die "no state from the setup phase"; fi

# ---------------------------------------------------------------------------------------------------------
if want setup; then
step "PostgreSQL and the backend"
for c in /opt/homebrew/opt/postgresql@*/bin /usr/local/opt/postgresql@*/bin /opt/homebrew/bin; do
  for d in $c; do [ -x "$d/initdb" ] && PG_BIN=$d && break 2; done
done
[ -n "$PG_BIN" ] || die "no PostgreSQL on this runner (brew install is done by the workflow before this script)"
printf '%s' "$PG_PASS" >"$WORK/pwfile"
"$PG_BIN/initdb" -D "$WORK/pgdata" -U neronet --pwfile "$WORK/pwfile" --auth=scram-sha-256 -E UTF8 >"$WORK/initdb.log" 2>&1 || { tail "$WORK/initdb.log"; die "initdb failed"; }
"$PG_BIN/pg_ctl" -D "$WORK/pgdata" -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -k $WORK" -l "$WORK/postgres.log" -w start >/dev/null || { tail "$WORK/postgres.log"; die "PostgreSQL did not start"; }
PGPASSWORD=$PG_PASS "$PG_BIN/createdb" -h 127.0.0.1 -p $PG_PORT -U neronet neronet_db || die "createdb failed"
pass "PostgreSQL on 127.0.0.1:$PG_PORT ($("$PG_BIN/postgres" --version))"

(cd "$REPO/console/backend" && npm ci --no-audit --no-fund >"$WORK/npm.log" 2>&1) || { tail -20 "$WORK/npm.log"; die "npm ci failed"; }
export NODE_ENV=production HOST=127.0.0.1 PORT=$API_PORT
export DATABASE_URL="postgresql://neronet:$PG_PASS@127.0.0.1:$PG_PORT/neronet_db"
export POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=$PG_PORT POSTGRES_USER=neronet POSTGRES_PASSWORD=$PG_PASS POSTGRES_DB=neronet_db
# No Valkey on this runner and none is configured: the address below has nobody listening.
export VALKEY_URL=redis://127.0.0.1:6399 VALKEY_HOST=127.0.0.1 VALKEY_PORT=6399
SOVEREIGN_JWT_SECRET=$(rand 32)
SOVEREIGN_REFRESH_SECRET=$(rand 32)
SOVEREIGN_AUDIT_HMAC_SECRET=$(rand 32)
SOVEREIGN_SHRED_KEK_SECRET=$(rand 32)
export SOVEREIGN_JWT_SECRET SOVEREIGN_REFRESH_SECRET SOVEREIGN_AUDIT_HMAC_SECRET SOVEREIGN_SHRED_KEK_SECRET
export SOVEREIGN_ADMIN_PASS=$ADMIN_PASS SOVEREIGN_REGISTRATION_TOKEN=$REG_TOKEN SOVEREIGN_MFA_MANDATORY=off
export SOVEREIGN_DATA_DIR="$WORK/backend-data" SOVEREIGN_CONTRACT_SCHEMA_DIR="$REPO/api/contract/v4" CORS_ORIGIN=$CONSOLE
mkdir -p "$SOVEREIGN_DATA_DIR"
(cd "$REPO/console/backend" && exec nohup node server.js </dev/null >"$WORK/backend.out" 2>"$WORK/backend.err") &
PIDS+=($!)
up=0
for ((i = 0; i < 90; i++)); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$CONSOLE/api/health")" = 200 ]; then up=1; break; fi
  sleep 1
done
[ "$up" = 1 ] || die "the backend did not become healthy"
pass "the console backend answers /api/health"
if cat "$WORK/backend.out" "$WORK/backend.err" | grep -q 'in-memory state bus'; then
  pass "no Valkey: the backend says it runs on its in-memory state bus"
else
  fail "the backend did not say it fell back to the in-memory bus"
fi

step "a mesh node as the peer"
(cd "$WORK" && exec env SOVEREIGN_REGISTRATION_TOKEN=$REG_TOKEN nohup "$BIN/sovereign-node" -control-url "$CONSOLE" -dataplane netstack \
  -overlay-echo-port $ECHO_PORT -wg-listen-port 51899 -identity "$WORK/peer.key" -socks-addr 127.0.0.1:1081 -http-addr 127.0.0.1:8088 \
  </dev/null >"$WORK/peer.out" 2>"$WORK/peer.err") &
PIDS+=($!)
pass "sovereign-node started (netstack, WireGuard on UDP 51899, overlay echo on $ECHO_PORT)"

# ---------------------------------------------------------------------------------------------------------
step "install the daemon"
[ -z "$(leftovers)" ] || die "the runner is not clean to begin with: $(leftovers)"
BEFORE_PF=$(pf_status)
echo "pf before: $BEFORE_PF"
sudo "$BIN/neronet-appd" install -control-url "$CONSOLE" -name ci-runner || die "install failed"
for ((i = 0; i < 40; i++)); do [ "$(cstate phase)" = signed_out ] && break; sleep 0.5; done
if [ "$(cstate phase)" = signed_out ]; then pass "the daemon answers on its socket, signed out"; else die "the daemon did not answer signed_out ($(ctl state 2>&1 | head -c 300))"; fi
if [ "$(stat -f '%Su %Mp%Lp' "$PROG")" = "root 0755" ] && [ "$(stat -f '%Su %Mp%Lp' /Library/LaunchDaemons/com.neronet.app.plist)" = "root 0644" ]; then
  pass "the program and the launchd job belong to root, not writable by others"
else
  fail "ownership of the program or the plist: $(stat -f '%Su %Mp%Lp' "$PROG") / $(stat -f '%Su %Mp%Lp' /Library/LaunchDaemons/com.neronet.app.plist)"
fi
DPID=$(sudo launchctl print system/com.neronet.app | sed -n 's/^[[:space:]]*pid = \([0-9]*\).*/\1/p' | head -1)
SVC_GID=$(dscl . -read /Groups/_neronetapp PrimaryGroupID | awk '{print $2}')
if [ -n "$DPID" ] && [ "$(ps -o user= -p "$DPID" | tr -d ' ')" = root ] && [ "$(ps -o rgid= -p "$DPID" | tr -d ' ')" = "$SVC_GID" ]; then
  pass "the daemon (pid $DPID) runs as root with the group _neronetapp (gid $SVC_GID)"
else
  fail "the daemon's user and group: $(ps -o user=,rgid=,gid= -p "${DPID:-0}" 2>&1) (want root, $SVC_GID)"
fi
case "$(stat -f '%Su %Mp%Lp' "$(dirname "$SOCKET")")" in
  "$(id -un) 0700") pass "the socket directory belongs to the person and admits nobody else" ;;
  *) fail "socket directory: $(stat -f '%Su %Mp%Lp' "$(dirname "$SOCKET")")" ;;
esac

step "another local user"
sudo dscl . -create /Users/neronetother
sudo dscl . -create /Users/neronetother UserShell /bin/bash
sudo dscl . -create /Users/neronetother UniqueID 1099
sudo dscl . -create /Users/neronetother PrimaryGroupID 20
sudo dscl . -create /Users/neronetother NFSHomeDirectory /var/empty
out=$(sudo -u neronetother "$BIN/neronet-appctl" -socket "$SOCKET" -service-uid 0 state 2>&1)
rc=$?
if [ $rc -ne 0 ] && ! echo "$out" | grep -q '"phase"'; then
  pass "another local user (uid 1099) is refused at the socket directory: $(echo "$out" | head -c 120)"
else
  fail "another user got through: $out"
fi
# Peer credentials alone: the directory and socket opened to everyone, a client as another uid is refused by LOCAL_PEERCRED.
if (cd "$BIN" && sudo ./clientcore.test -test.run 'TestAnotherLocalUserCannotUseTheSocket|TestRootIsNotAdmitted|TestSocketIsHandedToItsOwner|TestAHalfMade' -test.v -test.count=1) >"$WORK/peercred.out" 2>&1; then
  grep -E '^(=== RUN|--- (PASS|FAIL|SKIP)|    --- )' "$WORK/peercred.out" | head -20
  if grep -q -- '--- SKIP' "$WORK/peercred.out"; then fail "a peer-credential test was skipped"; else pass "LOCAL_PEERCRED refuses another uid when the socket is open to everyone (Go tests, run as root)"; fi
else
  tail -30 "$WORK/peercred.out"
  fail "the peer-credential tests failed"
fi

# ---------------------------------------------------------------------------------------------------------
step "a person with an authenticator, and a sign-in by code approved through the console API"
o=$(driver prepare) || die "prepare failed: $o"
pass "a person turned on an authenticator ($(echo "$o" | jget person))"
o=$(ctl signin)
CODE=$(echo "$o" | sed -n 's/.*"user_code":"\([^"]*\)".*/\1/p')
[ -n "$CODE" ] || die "no user code in the sign-in answer: $o"
driver approve "$CODE" || die "approve failed"
if wait_phase disconnected 90; then
  NODE_ID=$(cstate node_id)
  pass "signed in and joined as $NODE_ID for $(cstate account)"
else
  die "sign-in did not end with the app joined: $(ctl state)"
fi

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
pass "the peer is $PEER_NAME at $PEER_ADDR"

step "connect and reach the peer by its overlay address"
ctl connect >/dev/null
wait_phase connected 60 || { fail "connect failed: $(ctl state)"; die "cannot go on without a tunnel"; }
pass "the tunnel is up (method $(cstate method), transport $(cstate transport))"
if ifconfig utun233 2>/dev/null | grep -q "inet 100\." ; then
  pass "utun233 is up: $(ifconfig utun233 | awk '/inet /{print $2"/"$4}' | tr '\n' ' ')"
else
  fail "utun233 has no mesh address: $(ifconfig utun233 2>&1 | head -5)"
fi
ok=0
for ((i = 0; i < 60; i += 3)); do
  peer_echo "$PEER_ADDR:$ECHO_PORT" hello-first && ok=1 && break
  sleep 3
done
if peer_echo "$PEER_ADDR:$ECHO_PORT" hello-one; then pass "real TCP to $PEER_ADDR:$ECHO_PORT through the app's tunnel, echoed back"; else fail "the peer is not reachable by address (first tries ok=$ok)"; fi

step "the peer by name, through /etc/resolver"
if [ "$(cstate names.status)" = ok ] && [ "$(cstate names.method)" = resolver-files ]; then pass "the app reports mesh names as set up (resolver-files)"; else fail "names state: $(ctl state | head -c 400)"; fi
LABEL=$(echo "$PEER_NAME" | tr '[:upper:]' '[:lower:]')
resolve() { python3 -c 'import signal,socket,sys
signal.alarm(6)
try:
    print(" ".join(sorted({a[4][0] for a in socket.getaddrinfo(sys.argv[1], None, socket.AF_INET)})))
except Exception as e:
    print("")' "$1"; }
ADDRS=
for ((i = 0; i < 20; i++)); do
  ADDRS=$(resolve "$LABEL.mesh")
  [ -n "$ADDRS" ] && break
  sleep 0.5
done
if ! echo " $ADDRS " | grep -q " $PEER_ADDR "; then
  echo "-- diagnostics: names"
  dig +short +time=2 +tries=1 @100.100.100.100 "$LABEL.mesh" 2>&1 | sed 's/^/  dig @100.100.100.100: /'
  dscacheutil -q host -a name "$LABEL.mesh" 2>&1 | sed 's/^/  dscacheutil: /'
  scutil --dns 2>&1 | grep -B2 -A8 'domain   : mesh' | sed 's/^/  scutil: /'
  python3 -c 'import socket,sys; print(socket.getaddrinfo(sys.argv[1], None))' "$LABEL.mesh" 2>&1 | tail -2 | sed 's/^/  python: /'
  route -n get 100.100.100.100 2>&1 | sed 's/^/  route get: /'
  ping -c1 -t2 100.100.100.100 2>&1 | tail -2 | sed 's/^/  ping: /'
  sudo lsof -nP -iUDP:53 2>&1 | sed 's/^/  lsof: /'
  ifconfig lo0 2>&1 | grep -E 'inet ' | sed 's/^/  lo0: /'
  ifconfig utun233 2>&1 | sed 's/^/  ifconfig: /'; netstat -rn -f inet 2>&1 | grep -E '100\.|utun233' | sed 's/^/  route: /'
fi
if echo " $ADDRS " | grep -q " $PEER_ADDR "; then pass "$LABEL.mesh resolves to $PEER_ADDR with the system's own resolver (getaddrinfo)"; else fail "$LABEL.mesh did not resolve to $PEER_ADDR: '$ADDRS'"; fi
if peer_echo "$LABEL.mesh:$ECHO_PORT" by-name; then pass "real TCP to $LABEL.mesh, by name"; else fail "echo by name"; fi
if [ -z "$(resolve ghost.mesh)" ]; then pass "an unknown mesh name does not resolve"; else fail "an unknown mesh name resolved"; fi
if [ "$(sed -n 2p /etc/resolver/mesh)" = "nameserver 100.100.100.100" ] && [ -z "$(resolve example.invalid)" ]; then
  pass "/etc/resolver/mesh points at 100.100.100.100; other names are untouched ($(scutil --dns | grep -c 'domain   : mesh') resolver entry for mesh)"
else
  fail "resolver file: $(cat /etc/resolver/mesh 2>&1)"
fi

save_state
fi
if want kill; then
# ---------------------------------------------------------------------------------------------------------
step "kill switch on pf: off, lockdown with the tunnel up, a restart, off again"
ks() { echo "$(cstate kill_switch)/$(cstate kill_switch_mode)"; }
[ "$(ks)" = "off/auto" ] && pass "kill switch is off, mode auto, before the test" || fail "kill switch before: $(ks)"
capture
echo "off: packets to $LEAK_IP seen leaving $IFACE: $LEAK_COUNT"
if [ "$LEAK_COUNT" -gt 0 ]; then pass "off: the probe's packets leave through the network card ($LEAK_COUNT captured), so the probe is a real one"; else fail "off: the capture saw no packet of the probe: it would prove nothing"; fi
[ -z "$(anchor_rules)" ] && [ "$(pf_status)" = "$BEFORE_PF" ] && pass "off: no rule in our anchor, pf is $BEFORE_PF as before" || fail "off: anchor '$(anchor_rules)' pf $(pf_status)"

guard_start 300
ctl killswitch lockdown >/dev/null
[ "$(ks)" = "armed/lockdown" ] && pass "lockdown with the tunnel up: the app reports armed" || fail "after lockdown: $(ks)"
anchor_rules | sed 's/^/  rule: /'
if anchor_rules | grep -q 'block return out quick' && anchor_rules | grep -q "group = $(dscl . -read /Groups/_neronetapp PrimaryGroupID | awk '{print $2}')" && [ "$(pf_status)" = Enabled ]; then
  pass "lockdown: pf is enabled and our anchor holds the rules (block, service group, loopback, utun233)"
else
  fail "lockdown: the anchor does not hold the rules or pf is not enabled (pf $(pf_status))"
fi
capture
echo "lockdown: packets to $LEAK_IP seen leaving $IFACE: $LEAK_COUNT"
if [ "$LEAK_COUNT" -eq 0 ]; then pass "lockdown: the same probe puts no packet on the network card"; else fail "lockdown: $LEAK_COUNT packets of the probe left the machine"; fi
if peer_echo "$PEER_ADDR:$ECHO_PORT" under-lockdown; then pass "lockdown: the peer is still reached through the tunnel"; else fail "lockdown: the peer is not reachable"; fi
if peer_echo "$LABEL.mesh:$ECHO_PORT" name-lockdown; then pass "lockdown: and by name"; else fail "lockdown: by name"; fi
[ "$(cstate phase)" = connected ] && pass "lockdown: the tunnel stayed connected (the service's own packets pass: group match)" || fail "lockdown: phase $(cstate phase)"

# A restart of the service while armed: the rules stay in the kernel, and the new process finds the peer.
sudo launchctl kickstart -k system/com.neronet.app
if anchor_rules | grep -q 'block return out quick'; then pass "restart: the rules are still in the kernel right after the daemon was killed"; else fail "restart: no rules right after the kill"; fi
capture
if [ "$LEAK_COUNT" -eq 0 ]; then pass "restart: still no packet of the probe leaves, with the daemon down or coming up"; else fail "restart: $LEAK_COUNT packets left"; fi
if wait_phase connected 90; then pass "restart: the daemon is back and the tunnel resumed by itself"; else fail "restart: phase $(cstate phase)"; fi
ok=0
for ((i = 0; i < 60; i += 3)); do peer_echo "$PEER_ADDR:$ECHO_PORT" after-restart && ok=1 && break; sleep 3; done
[ "$ok" = 1 ] && pass "restart: the peer answers again under lockdown" || fail "restart: the peer does not answer"
[ "$(ks)" = "armed/lockdown" ] && pass "restart: still armed, mode lockdown from the stored file" || fail "restart: $(ks)"

ctl killswitch off >/dev/null
guard_stop
[ ! -s "$WORK/guard.txt" ] || fail "$(cat "$WORK/guard.txt")"
[ "$(ks)" = "off/off" ] && pass "off again: the app reports off" || fail "after off: $(ks)"
if [ -z "$(anchor_rules)" ] && [ "$(pf_status)" = "$BEFORE_PF" ] && [ ! -e "$STATE_DIR/pf-token" ]; then
  pass "off: our anchor is empty, pf is $BEFORE_PF again (the reference was given back) and the token file is gone"
else
  fail "off: anchor '$(anchor_rules)' pf $(pf_status) token $(ls "$STATE_DIR" 2>&1)"
fi
capture
if [ "$LEAK_COUNT" -gt 0 ]; then pass "off again: the probe's packets leave ($LEAK_COUNT), the machine is as before"; else fail "off again: the probe does not leave"; fi
ctl killswitch auto >/dev/null

save_state
fi
if want end; then
# ---------------------------------------------------------------------------------------------------------
step "disconnect, uninstall, and nothing is left"
ctl disconnect >/dev/null
for ((i = 0; i < 20; i++)); do [ "$(cstate phase)" = disconnected ] && break; sleep 0.5; done
if [ ! -e /etc/resolver/mesh ] && ! ifconfig utun233 >/dev/null 2>&1; then pass "disconnected: the resolver files and utun233 are gone while the daemon runs"; else fail "after disconnect: $(ls /etc/resolver 2>&1) $(ifconfig utun233 2>&1 | head -1)"; fi
ctl connect >/dev/null
wait_phase connected 60 || fail "reconnect before uninstall"
sudo "$PROG" uninstall -purge-state || fail "uninstall failed"
L=$(leftovers)
[ -z "$L" ] && pass "uninstall from a connected daemon: nothing is left (plist, job, utun, resolver files, pf anchor, pf token, socket, program, group, log)" || fail "left behind: $L"
[ "$(pf_status)" = "$BEFORE_PF" ] && pass "pf is $BEFORE_PF, as before the run" || fail "pf is $(pf_status), was $BEFORE_PF"
[ ! -e "/Library/Application Support/NeroNet" ] && pass "the state directory is gone (-purge-state)" || fail "state left: $(ls "/Library/Application Support/NeroNet")"

save_state
fi
echo
if [ "$FAILED" -eq 0 ]; then echo "ALL CHECKS PASSED"; else echo "$FAILED CHECK(S) FAILED"; fi
exit "$FAILED"
