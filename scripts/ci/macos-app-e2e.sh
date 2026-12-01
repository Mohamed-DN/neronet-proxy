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
# PHASE is all (the default), or setup, exit, kill, end, cleanup, run one after the other as separate workflow steps:
# while the kill switch is armed the runner cannot send its log to GitHub, so the steps before it are complete
# in the log, and the state (secrets, process ids, the peer's address) is passed on in a file of the work directory.
#
# Steps, each of which fails the script:
#   1. PostgreSQL and the backend come up; a person with an authenticator exists
#   2. the daemon is installed (neronet-appd install) and answers signed out; a second local user is refused
#   3. a sign-in by code is approved through the console API; the tunnel comes up on a real utun
#   4. the peer is reached by overlay address and by name (/etc/resolver); an unknown name is not resolved
#   5. the direct exit (phase exit): two more peers as exits, the exit chosen in the app: routes, DNS through the exit,
#      the pf kill switch armed by mode auto, LAN refused and let through, nothing of an ordinary process on the card
#      through two switches and the death of an exit, clearing restores routes, DNS and pf exactly
#   6. kill switch: with it off the probe's packets leave the network card (so the probe is real); in
#      lockdown none does while the tunnel still works; a restart of the daemon keeps it armed; off again
#      restores pf exactly (disabled, no anchor, no token)
#   7. disconnect and uninstall leave nothing: no plist, job, utun, resolver file, pf anchor or token, socket,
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
if want exit; then
# ---------------------------------------------------------------------------------------------------------
# The direct exit (ADR 0032 addendum) on macOS. Two more peers run as exits (the exit bridge) on the computer of the
# app, so what can and cannot be shown is bounded by that: the exit's own dial to a public address would follow the
# app's routes into the utun again (see the ADR), so this section proves what the app does to THIS computer - routes,
# DNS, the pf kill switch, and that no packet of an ordinary process leaves the network card - and not what a remote
# server sees. Counting is on the card (tcpdump), outbound packets only, from the source ports of the probe
# (40001-40009, below the dynamic range, so no other program uses them).
step "two peers as exits, and the exit chosen in the app"
: >"$WORK/exitdns.log"
(exec nohup node "$REPO/scripts/ci/fake-dns.mjs" 127.0.0.1 5399 "$WORK/exitdns.log" </dev/null >"$WORK/fakedns.out" 2>"$WORK/fakedns.err") &
PIDS+=($!)
for spec in "a 51898 1082 8089" "b 51897 1083 8090"; do
  set -- $spec
  (cd "$WORK" && exec env SOVEREIGN_REGISTRATION_TOKEN=$REG_TOKEN SOVEREIGN_EXIT_DNS=127.0.0.1:5399 nohup "$BIN/sovereign-node" -control-url "$CONSOLE" -dataplane netstack -enable-exit=true \
    -wg-listen-port "$2" -identity "$WORK/exit-$1.key" -socks-addr "127.0.0.1:$3" -http-addr "127.0.0.1:$4" </dev/null >"$WORK/exit-$1.out" 2>"$WORK/exit-$1.err") &
  PIDS+=($!)
  [ "$1" = a ] && EXIT_A_PID=$!
done
driver selfservice >/dev/null || fail "the organisation's exit policy could not be set"
ids=
for ((i = 0; i < 90; i++)); do
  EXITS_JSON=$(ctl exits 2>&1)
  # The exits are the entries of "exits"; the app's own state in the same answer has a node_id too.
  ids=$(echo "$EXITS_JSON" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    sys.exit(0)
print(*[e["node_id"] for e in (d.get("exits") or {}).get("exits", [])], sep=chr(10))')
  [ "$(echo "$ids" | grep -c .)" -ge 2 ] && break
  sleep 1
done
if [ "$(echo "$ids" | grep -c .)" -ge 2 ] && echo "$EXITS_JSON" | grep -q '"can_choose":true'; then
  XA=$(echo "$ids" | sed -n 1p)
  XB=$(echo "$ids" | sed -n 2p)
  pass "the console offers both exits: $XA, $XB"
else
  fail "exits offered: $EXITS_JSON"
  die "no exits to choose"
fi
exit_status() { cstate exit_status; }
wait_exit_status() {
  local i
  for ((i = 0; i < $2; i += 2)); do
    [ "$(exit_status)" = "$1" ] && return 0
    sleep 2
  done
  return 1
}
cat >"$WORK/exitprobe.py" <<'PY'
import socket, sys, time
ip, port = sys.argv[1], int(sys.argv[2])
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
u.bind(("", 40001))
for _ in range(5):
    try:
        u.sendto(b"\x01\x02\x03", (ip, port))
    except OSError:
        pass
    time.sleep(0.1)
t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
t.bind(("", 40002))
t.settimeout(3)
try:
    t.connect((ip, port))
    print("tcp connected")
except OSError as e:
    print("tcp:", e)
PY
cat >"$WORK/lanprobe.py" <<'PY'
import socket, sys, time
ip, port = sys.argv[1], int(sys.argv[2])
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
for _ in range(5):
    try:
        u.sendto(bytes([1, 2, 3]), (ip, port))
    except OSError as e:
        print("udp:", e)
    time.sleep(0.1)
t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
t.settimeout(3)
try:
    t.connect((ip, port))
    print("tcp connected")
except OSError as e:
    print("tcp:", e)
PY
CARD_TP=
card_start() { # ip [extra tcpdump filter]
  : >"$WORK/card.txt"
  sudo tcpdump -n -l -U -i "$IFACE" "(dst host $1 ${2:-and src portrange 40001-40009})" >"$WORK/card.txt" 2>/dev/null &
  CARD_TP=$!
  sleep 2
}
card_stop() { # ip -> CARD_COUNT (an IP packet to the address, or an ARP request for it)
  sleep 1
  sudo kill "$CARD_TP" 2>/dev/null
  wait "$CARD_TP" 2>/dev/null
  CARD_COUNT=$(grep -c -E "> $1\.|who-has $1 " "$WORK/card.txt" || true)
  head -2 "$WORK/card.txt" | sed 's/^/  card: /'
}
eprobe() { python3 "$WORK/exitprobe.py" "$1" "$2" 2>&1 | sed 's/^/  probe: /'; }
card_count() { card_start "$1" "${3:-}"; eprobe "$1" "$2"; card_stop "$1"; }
# The local network is probed with nc, a program of the system: with the exit on, Python got "no route to host" for the
# gateway with or without a bound port and nc did not (see the ADR; macOS's local network privacy is the suspect).
lanprobe() {
  nc -z -w 2 "$1" "$2" 2>&1 | sed 's/^/  probe tcp: /'
  nc -u -z -w 1 "$1" "$2" 2>&1 | sed 's/^/  probe udp: /'
  nc -u -z -w 1 "$1" "$2" 2>&1 | sed 's/^/  probe udp: /'
}
lan_count() { card_start "$GATEWAY" "and dst port 8080"; lanprobe "$GATEWAY" 8080; card_stop "$GATEWAY"; }
resolve1() { python3 -c 'import signal,socket,sys
signal.alarm(8)
try:
    print(" ".join(sorted({a[4][0] for a in socket.getaddrinfo(sys.argv[1], None, socket.AF_INET)})))
except Exception:
    print("")' "$1"; }
all_services() { networksetup -listallnetworkservices | tail -n +2 | grep -v '^\*'; }
dns_snapshot() { while IFS= read -r s; do echo "$s: $(networksetup -getdnsservers "$s" | tr '\n' ' ')"; done < <(all_services); }
utun_routes() { netstat -rn -f inet | grep -w utun233 | awk '{print $1, $2}' | sort; }
default_route() { netstat -rn -f inet | awk '$1 == "default" && $3 !~ /I/ {print $1, $2, $4}' | sort | head -3; }
GATEWAY=$(route -n get default | awk '/gateway:/{print $2}')
RESOLVER=$(scutil --dns | awk '/nameserver\[0\]/{print $3; exit}')
echo "the card's gateway (a host of the local network): $GATEWAY; the network's own resolver: $RESOLVER"

ctl killswitch auto >/dev/null
[ "$(cstate kill_switch)" != armed ] && pass "with no exit the automatic kill switch is not armed" || fail "armed with no exit"
DNS_BEFORE=$(dns_snapshot)
UTUN_BEFORE=$(utun_routes)
DEF_BEFORE=$(default_route)
card_count "$LEAK_IP" 9
C0=$CARD_COUNT
[ "$C0" -gt 0 ] && pass "(red first) with no exit the ordinary probe's packets reach the card: $C0 counted" || fail "the card counted nothing with no exit: a zero later would prove nothing"
card_start "$RESOLVER" "and dst port 53"
resolve1 inet-echo.test >/dev/null
card_stop "$RESOLVER"
D0=$CARD_COUNT
[ "$D0" -gt 0 ] && pass "(red first) with no exit a lookup puts DNS packets on the card for the network's resolver: $D0" || fail "no DNS packet counted with no exit"
[ -z "$(resolve1 inet-echo.test)" ] && pass "with no exit the name only the exit resolver knows does not resolve" || fail "inet-echo.test resolved with no exit"

lan_count
L0=$CARD_COUNT
route -n get "$GATEWAY" 2>&1 | sed 's/^/  route get gateway (no exit): /'
netstat -rn -f inet 2>&1 | head -25 | sed 's/^/  netstat (no exit): /'
[ "$L0" -gt 0 ] && pass "(red first) with no exit the probe's packets for the local network ($GATEWAY) reach the card: $L0 counted" || fail "the card counted nothing for the local network with no exit: a zero later would prove nothing"
# The runner's own connections to GitHub would be captured by the exit's routes for the minutes the measurements take (the
# job is then marked cancelled although every check passed). Host routes through the real gateway keep them where they
# are; they name only addresses the runner program is talking to, none of the probes' addresses, and are deleted below.
AGENT_IPS=$(sudo lsof -nP -iTCP -sTCP:ESTABLISHED 2>/dev/null | awk '/Runner/ { n = split($9, a, "->"); if (n == 2) { sub(/:[0-9]+$/, "", a[2]); print a[2] } }' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | sort -u)
for ip in $AGENT_IPS; do sudo /sbin/route -n add -host "$ip" "$GATEWAY" >/dev/null 2>&1 && echo "  kept the runner's connection to $ip on the real gateway"; done
agent_routes_off() { for ip in $AGENT_IPS; do sudo /sbin/route -n delete -host "$ip" >/dev/null 2>&1; done; }
guard_start 240
ctl exit "$XA" >"$WORK/exit.out" 2>&1 && pass "the app chose exit $XA" || fail "choosing the exit failed: $(cat "$WORK/exit.out")"
wait_exit_status answering 120 && pass "the exit answers: it completed a WireGuard handshake (exit_status answering)" || fail "the exit never answered: $(ctl state)"
[ "$(cstate exit_node_id)" = "$XA" ] && pass "the state names the exit: $XA" || fail "state: $(ctl state | head -c 300)"
[ "$(cstate kill_switch)" = armed ] && pass "the automatic kill switch armed itself with the exit" || fail "kill switch with an exit: $(cstate kill_switch)"
anchor_rules | sed 's/^/  rule: /'
anchor_rules | grep -q 'block return out quick' && pass "pf: our anchor holds the block rule while the exit is on" || fail "pf: no block rule in the anchor"
# Armed it cuts the runner's link to GitHub, so it is armed only as long as its own checks take: here, and again below for
# the local network. Everything between is the routes alone, with pf off (which is the stronger test of them).
guard_stop
ctl killswitch off >/dev/null
sleep 2
[ "$(cstate kill_switch)" = off ] && pass "kill switch turned off after its own checks; the exit stays on" || fail "kill switch: $(cstate kill_switch)"
NR=$(netstat -rn -f inet | grep -w utun233 | grep -cE '^(0/1|128\.0/1|128/1) ')
[ "$NR" -ge 2 ] && pass "the routes 0/1 and 128.0/1 are on utun233" || fail "routes on utun233: $(netstat -rn -f inet | grep -w utun233 | tr '\n' ';')"
netstat -rn -f inet -n | grep -E '^(0/1|128\.0/1|128/1) ' | sed 's/^/  route: /'
BR=$(route -n get "$LEAK_IP" | awk '/interface:/{print $2}')
[ "$BR" = utun233 ] && pass "the best route to $LEAK_IP is on utun233" || fail "the best route to $LEAK_IP is on $BR"
[ "$(default_route)" = "$DEF_BEFORE" ] && pass "the network's default route is untouched: $(echo "$DEF_BEFORE" | head -1)" || fail "default route changed: $(default_route)"
SVC_DNS=$(networksetup -getdnsservers "$(all_services | head -1)" | tr '\n' ' ')
[ "$SVC_DNS" = "100.100.100.100 " ] && pass "DNS: every enabled network service has 100.100.100.100 as its only server" || fail "DNS servers of the first service: $SVC_DNS"
[ "$(cstate names.status)" = ok ] && pass "the app reports names as set up ($(cstate names.method))" || fail "names: $(ctl state | head -c 300)"
peer_echo "$PEER_ADDR:$ECHO_PORT" with-exit && pass "the mesh peer is still reachable with the exit on" || fail "the peer is not reachable with the exit on"
ADDRS=
for ((i = 0; i < 20; i++)); do ADDRS=$(resolve1 inet-echo.test); [ -n "$ADDRS" ] && break; sleep 0.5; done
if [ "$ADDRS" != 198.51.100.80 ]; then
  echo "-- diagnostics: DNS through the exit"
  scutil --dns 2>&1 | head -40 | sed 's/^/  scutil: /'
  dscacheutil -q host -a name inet-echo.test 2>&1 | sed 's/^/  dscacheutil: /'
  dig +short +time=2 +tries=1 @100.100.100.100 inet-echo.test 2>&1 | sed 's/^/  dig @100.100.100.100: /'
  route -n get 100.100.100.100 2>&1 | sed 's/^/  route get: /'
  sudo tcpdump -n -l -U -i en0 'host 100.100.100.100' >"$WORK/dns-en0.txt" 2>&1 &
  dp1=$!
  sudo tcpdump -n -l -U -i utun233 'port 53' >"$WORK/dns-utun.txt" 2>&1 &
  dp2=$!
  sleep 2
  resolve1 inet-echo.test >/dev/null
  dig +short +time=2 +tries=1 @100.100.100.100 inet-echo.test >/dev/null 2>&1
  sleep 1
  sudo kill "$dp1" "$dp2" 2>/dev/null
  wait "$dp1" "$dp2" 2>/dev/null
  head -6 "$WORK/dns-en0.txt" | sed 's/^/  en0: /'
  head -6 "$WORK/dns-utun.txt" | sed 's/^/  utun233: /'
  python3 -c 'import socket
q = bytes([0x12,0x34,1,0,0,1,0,0,0,0,0,0,9]) + b"inet-echo" + bytes([4]) + b"test" + bytes([0,0,1,0,1])
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(2)
try:
    s.sendto(q, ("127.0.0.1", 5399))
    r = s.recvfrom(512)[0]
    print("answer of", len(r), "bytes, last four", list(r[-4:]))
except Exception as e:
    print("no answer:", e)' 2>&1 | sed 's/^/  fake DNS asked directly: /'
  sed 's/^/  fake dns log: /' "$WORK/exitdns.log"
  for f in exit-a.err fakedns.err; do echo "---- $f"; tail -25 "$WORK/$f" 2>/dev/null; done
fi
[ "$ADDRS" = 198.51.100.80 ] && pass "DNS through the exit: inet-echo.test resolves to 198.51.100.80, a name only the exit's resolver knows" || fail "inet-echo.test: '$ADDRS'"
grep -qx 'inet-echo.test' "$WORK/exitdns.log" && pass "the exit's own upstream resolver saw the name" || fail "the exit resolver did not see inet-echo.test"
card_start "$RESOLVER" "and dst port 53"
resolve1 example-lookup.test >/dev/null
card_stop "$RESOLVER"
[ "$CARD_COUNT" -eq 0 ] && pass "no DNS query reached the network's resolver on the card (0 with the exit on, $D0 with none)" || fail "$CARD_COUNT DNS packets left for the network's resolver"

step "nothing leaves the network card: two switches of exit and the death of an exit (routes alone, pf off)"
[ "$(cstate kill_switch)" = off ] && pass "kill switch off for the measurement, the exit still on" || fail "kill switch: $(cstate kill_switch)"
ping -c1 -t2 "$GATEWAY" 2>&1 | sed 's/^/  ping gateway (exit on, pf off): /'
lan_count
echo "  with the exit on and pf off the local network gets $CARD_COUNT packets on the card (a socket that binds no port first)"
card_start "$GATEWAY" "and dst port 8080"
eprobe "$GATEWAY" 8080
card_stop "$GATEWAY"
echo "  and $CARD_COUNT packets from a socket that binds a source port first (recorded, not a check)"
# Diagnostics of the local network with the exit on (it is reached with no exit): which route takes it away?
ifconfig en0 2>&1 | head -8 | sed 's/^/  ifconfig en0: /'
netstat -s -p ip 2>&1 | grep -i -E "no route|dropped|discarded" | sed 's/^/  netstat -s before: /'
sudo tcpdump -n -l -U -i pktap,all -k NP "host $GATEWAY" >"$WORK/lan-pktap.txt" 2>&1 &
pk=$!
sleep 2
nc -z -w 2 -v "$GATEWAY" 8080 2>&1 | sed 's/^/  nc: /'
ping -c1 -t2 "$GATEWAY" 2>&1 | sed 's/^/  ping (pktap): /'
sleep 1
sudo kill "$pk" 2>/dev/null
wait "$pk" 2>/dev/null
head -8 "$WORK/lan-pktap.txt" | sed 's/^/  pktap: /'
netstat -s -p ip 2>&1 | grep -i -E "no route|dropped|discarded" | sed 's/^/  netstat -s after: /'
sudo tcpdump -n -l -U -i utun233 "host $GATEWAY" >"$WORK/lan-utun.txt" 2>&1 &
dp1=$!
sleep 2
eprobe "$GATEWAY" 8080 >/dev/null
sleep 1
sudo kill "$dp1" 2>/dev/null
wait "$dp1" 2>/dev/null
head -4 "$WORK/lan-utun.txt" | sed 's/^/  utun233: /'
SCOPED_GW=$(netstat -rn -f inet | awk '$1 == "default" && $3 ~ /I/ {print $2; exit}')
if [ -n "$SCOPED_GW" ]; then
  sudo /sbin/route -n delete -ifscope "$IFACE" default "$SCOPED_GW" 2>&1 | sed 's/^/  route: /'
  lan_count
  echo "  without the scoped default route the local network gets $CARD_COUNT packets on the card"
  sudo /sbin/route -n add -ifscope "$IFACE" default "$SCOPED_GW" 2>&1 | sed 's/^/  route: /'
fi
sudo /sbin/route -n delete -net 0.0.0.0/1 -interface utun233 2>&1 | sed 's/^/  route: /'
lan_count
echo "  without the 0/1 route the local network gets $CARD_COUNT packets on the card"
sudo /sbin/route -n add -net 0.0.0.0/1 -interface utun233 2>&1 | sed 's/^/  route: /'
card_start "$LEAK_IP"
eprobe "$LEAK_IP" 9
ctl exit "$XB" >/dev/null 2>&1; S1=$(cstate exit_node_id)
eprobe "$LEAK_IP" 9
ctl exit "$XA" >/dev/null 2>&1; S2=$(cstate exit_node_id)
eprobe "$LEAK_IP" 9
card_stop "$LEAK_IP"
[ "$S1" = "$XB" ] && [ "$S2" = "$XA" ] && pass "switched to the other exit and back without coming down" || fail "switch: $S1 $S2"
[ "$CARD_COUNT" -eq 0 ] && pass "through two switches of exit no packet of the probe left the card: 0 (it was $C0 with no exit)" || fail "$CARD_COUNT packets left the card during the switches"
[ "$(netstat -rn -f inet | grep -w utun233 | grep -cE '^(0/1|128\.0/1|128/1) ')" -ge 2 ] && pass "the routes were in place after the switches" || fail "routes after the switches"
kill "$EXIT_A_PID" 2>/dev/null
echo "exit a stopped; probing for 40 s"
card_start "$LEAK_IP"
for _ in 1 2 3 4; do eprobe "$LEAK_IP" 9; sleep 6; done
card_stop "$LEAK_IP"
[ "$CARD_COUNT" -eq 0 ] && pass "with the exit dead not one packet of the probe left the card: 0 (nothing falls back to the open network)" || fail "$CARD_COUNT packets left the card with the exit dead"
case "$(exit_status)" in active | answering | not_answering) pass "exit_status with the exit dead: $(exit_status)" ;; *) fail "exit_status: $(exit_status)" ;; esac
[ "$(netstat -rn -f inet | grep -w utun233 | grep -cE '^(0/1|128\.0/1|128/1) ')" -ge 2 ] && pass "the routes stay while the exit is dead" || fail "the routes were removed with the exit dead"
ctl exit "$XB" >/dev/null 2>&1
wait_exit_status answering 120 && pass "choosing the other exit while one is dead works: it answers" || fail "after moving to the live exit: $(ctl state | head -c 300)"

step "the local network, with mode auto again: refused while denied, let through after allow (pf armed)"
guard_start 240
ctl killswitch auto >/dev/null
sleep 2
[ "$(cstate kill_switch)" = armed ] && pass "mode auto again: armed with the exit still on" || fail "kill switch: $(cstate kill_switch)"
lan_count
[ "$CARD_COUNT" -eq 0 ] && pass "LAN denied (the default): no packet for $GATEWAY left the card" || fail "LAN denied: $CARD_COUNT packets for the local network left"
ctl lan allow >/dev/null
sleep 2
anchor_rules | sed 's/^/  rule after lan allow: /'
route -n get "$GATEWAY" 2>&1 | sed 's/^/  route get gateway: /'
arp -an 2>&1 | head -5 | sed 's/^/  arp: /'
netstat -rn -f inet 2>&1 | head -25 | sed 's/^/  netstat (exit, lan allowed): /'
ping -c1 -t2 "$GATEWAY" 2>&1 | sed 's/^/  ping gateway: /'
sudo /sbin/pfctl -a "$ANCHOR" -vsr 2>&1 | grep -v ALTQ | sed 's/^/  pf -vsr: /'
sudo /sbin/pfctl -si 2>&1 | head -12 | sed 's/^/  pf -si: /'
lan_count
[ "$CARD_COUNT" -gt 0 ] && pass "LAN allowed: packets for $GATEWAY leave the card ($CARD_COUNT counted)" || fail "after lan allow no packet for the local network left the card"
[ "$(cstate allow_lan)" = True ] && pass "the state says the LAN is allowed" || fail "allow_lan: $(cstate allow_lan)"
ctl lan deny >/dev/null
sleep 2
lan_count
[ "$CARD_COUNT" -eq 0 ] && pass "lan deny: refused again, nothing left the card" || fail "after lan deny $CARD_COUNT packets left"

step "clear the exit: routes, DNS and the kill switch are as before"
agent_routes_off
ctl exit "" >"$WORK/exit.out" 2>&1 || fail "clearing the exit failed: $(cat "$WORK/exit.out")"
sleep 3
guard_stop
[ ! -s "$WORK/guard.txt" ] || fail "$(cat "$WORK/guard.txt")"
[ -z "$(cstate exit_node_id)" ] && [ -z "$(exit_status)" ] && pass "the state has no exit" || fail "state after clearing: $(cstate exit_node_id) $(exit_status)"
[ "$(cstate kill_switch)" != armed ] && pass "the automatic kill switch disarmed itself" || fail "still armed after clearing"
[ -z "$(anchor_rules)" ] && [ "$(pf_status)" = "$BEFORE_PF" ] && pass "pf is $BEFORE_PF again and our anchor is empty" || fail "pf after clearing: '$(anchor_rules)' $(pf_status)"
[ "$(netstat -rn -f inet | grep -w utun233 | grep -cE '^(0/1|128\.0/1|128/1) ')" -eq 0 ] && pass "no route of the exit is left" || fail "routes left on utun233"
[ "$(utun_routes)" = "$UTUN_BEFORE" ] && pass "the routes of utun233 are exactly as before the exit" || fail "utun233 routes differ: $(utun_routes | tr '\n' ';')"
[ "$(default_route)" = "$DEF_BEFORE" ] && pass "the default route is as before" || fail "default route after clearing: $(default_route)"
DNS_AFTER=$(dns_snapshot)
[ "$DNS_AFTER" = "$DNS_BEFORE" ] && pass "the DNS servers of every network service are exactly as before the exit" || fail "DNS before: $DNS_BEFORE / after: $DNS_AFTER"
[ ! -e "$STATE_DIR/dns-restore.json" ] && pass "the DNS restore file is gone" || fail "dns-restore.json is left"
[ -z "$(resolve1 inet-echo.test)" ] && pass "DNS is the network's own again: the exit resolver's name no longer resolves" || fail "inet-echo.test still resolves after clearing"
card_count "$LEAK_IP" 9
[ "$CARD_COUNT" -gt 0 ] && pass "(and the card counts again: $CARD_COUNT packets leave the normal way now that there is no exit)" || fail "the card counted nothing after clearing"
lan_count
[ "$CARD_COUNT" -gt 0 ] && pass "(and the local network is reached again after clearing: $CARD_COUNT packets on the card)" || fail "the local network shows nothing on the card after clearing either"
peer_echo "$PEER_ADDR:$ECHO_PORT" after-exit && pass "the mesh peer is reachable after clearing" || fail "the peer is not reachable after clearing"
kill "$(pgrep -f 'exit-b.key' | head -1)" 2>/dev/null || true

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
