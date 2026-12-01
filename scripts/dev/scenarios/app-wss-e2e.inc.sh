# shellcheck shell=sh
# Sourced by scripts/dev/test-app-e2e.sh --wss; not run on its own. POSIX sh.
#
# The app's fallback to WireGuard inside TLS to a relay (ADR 0040 part C), with the real binaries: neronet-appd as
# root with a kernel interface, three real mesh nodes, two real derp-v2 relays the console lists, and the
# organisation's transport policy allowing udp and derp. UDP is blocked inside the app's own network namespace
# with nftables (never a flag in the app), and every claim is a counter or a clock:
#
#   udpwatch    what leaves eth0 to the relays (TCP 8443, the relay's port in this lab, 443 in production) and
#               what leaves as UDP with the service's mark, plus how many UDP packets the block dropped
#   leakwatch   what leaves eth0 without the service's mark, while a probe of an ordinary user keeps sending
#   clocks      the time from `connect` to "connected", with and without the memory of the network
#
# Needs from test-app-e2e.sh: pass, fail, ctl, field, sh_in, driver, phase, wait_phase, reach, start_service,
# $WORK $APP $CANARY $CANARY_IP $NET $PEER $ENGINE $PROJECT $ECHO_PORT.

echo "== wss: WireGuard over the relay when UDP is blocked"

now_ms() { echo $(($(date +%s%N) / 1000000)); }
cid_of() { $ENGINE ps -q --filter "name=^${PROJECT}[-_]$1[-_]1\$" | head -1; }
# shellcheck disable=SC2016 # a Go template, not a shell expansion
ip_on_net() { $ENGINE inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$1"; }
as_user() { $ENGINE exec --user 10001 "$APP" "$@"; }
transport() { ctl state 2> /dev/null | field transport; }
wait_transport() {
  i=0
  while [ "$i" -lt "$2" ]; do
    [ "$(transport)" = "$1" ] && return 0
    sleep 1
    i=$((i + 1))
  done
  return 1
}
# One counter of a table in the app's namespace: packets or bytes.
ncount() { sh_in "nft list table inet $1" | sed -n "s/.*packets \\([0-9]*\\) bytes \\([0-9]*\\) .*comment \"$2\".*/\\$3/p" | head -1; }
pk() { ncount "$1" "$2" 1; }
by() { ncount "$1" "$2" 2; }
# Where each step left the watch, so that a count that moves can be put at a step.
chk() { echo "  leak4 after $1: $(pk leakwatch leak4), dnsleak $(pk leakwatch dnsleak)"; }
restart_service() {
  sh_in 'killall -9 neronet-appd'
  start_service
  wait_phase disconnected 60
  chk "a restart"
}
# Connect and time it: seconds (one decimal) from the command to "connected", or "failed".
timed_connect() {
  t0=$(now_ms)
  if ctl connect > "$WORK/conn.out" 2>&1 && wait_phase connected 120; then
    t1=$(now_ms)
    echo "$(((t1 - t0) / 1000)).$((((t1 - t0) % 1000) / 100))"
  else
    echo failed
  fi
}
secs() { echo "${1%.*}"; }

# --- the stage ---
PGC=$(cid_of postgres)
[ -n "$PGC" ] || die "no postgres container to read the relay homes from"
homed() { $ENGINE exec "$PGC" psql -U neronet -d neronet_db -tA -c "SELECT count(*) FROM nodes WHERE jsonb_array_length(relay_homes) >= 1 AND relay_homes_reported_at > now() - interval '60 seconds'" 2> /dev/null | tr -d ' \r'; }
echo "  waiting for every node, the app included, to be homed on the relays"
i=0
until [ "$(homed)" -ge 4 ] 2> /dev/null || [ "$i" -ge 240 ]; do
  sleep 5
  i=$((i + 5))
done
[ "$(homed)" -ge 4 ] 2> /dev/null && pass "four nodes (three real nodes and the app) report a relay home after ${i}s" || die "fewer than four nodes are homed on the relays: $(homed)"
RA_IP=$(ip_on_net "$(cid_of derp-a)")
RB_IP=$(ip_on_net "$(cid_of derp-b)")
[ -n "$RA_IP" ] && [ -n "$RB_IP" ] || die "the relays have no address"
LAN_CIDR=$(sh_in 'ip -4 route show dev eth0 scope link' | head -1 | cut -d' ' -f1)
[ -n "$LAN_CIDR" ] || die "no local network route"
echo "  relays at $RA_IP and $RB_IP; local network $LAN_CIDR"

cat > "$WORK/wsswatch.nft" << NFT
table inet udpwatch {
  chain post {
    type filter hook postrouting priority 100; policy accept;
    oifname "eth0" meta l4proto udp udp dport != 53 counter comment "udp_out"
    oifname "eth0" tcp dport 8443 ip daddr { $RA_IP, $RB_IP } counter comment "relay_out"
  }
}
table inet leakwatch {
  set seen4 { type ipv4_addr; flags dynamic; size 64; }
  chain post {
    type filter hook postrouting priority 100; policy accept;
    oifname "eth0" meta mark != 0x4e45 ip daddr $CANARY_IP counter comment "dnsleak"
    oifname "eth0" meta mark != 0x4e45 ip daddr != $LAN_CIDR add @seen4 { ip daddr } counter comment "leak4"
    oifname "eth0" meta mark != 0x4e45 ip6 daddr != { fe80::/10, ff02::/16 } counter comment "leak6"
  }
}
NFT
$ENGINE exec -i "$APP" nft -f - < "$WORK/wsswatch.nft" || die "the counters could not be installed"
# The block itself, installed later; its counters say how many UDP packets it dropped. DNS is let through, as
# in the derp scenario.
cat > "$WORK/udpblock.nft" << NFT
table inet udpblock {
  chain out {
    type filter hook output priority -10; policy accept;
    meta l4proto udp udp dport != 53 counter drop comment "dropped_out"
  }
  chain in {
    type filter hook input priority -10; policy accept;
    meta l4proto udp udp sport != 53 counter drop comment "dropped_in"
  }
}
NFT
dropped() { echo $(($(pk udpblock dropped_out) + $(pk udpblock dropped_in))); }
# What the app itself sent that the block dropped (the input side also counts what the peers send it).
dropped_out() { pk udpblock dropped_out; }

# An echo of 90000 bytes, from inside the container: the command line stays short.
cat > "$WORK/big.sh" << 'BIG'
#!/bin/sh
# big.sh HOST PORT: send 90000 bytes through the tunnel to the echo and print how many came back.
/bin/neronet-appctl echo direct "$1:$2" "$(head -c 90000 /dev/zero | tr '\0' a)" | tr -d '\n' | wc -c
BIG
$ENGINE exec -i "$APP" sh -c 'cat > /tmp/big.sh && chmod 755 /tmp/big.sh' < "$WORK/big.sh"
big_echo() { sh_in "/tmp/big.sh $1 $ECHO_PORT" 2> /dev/null | tr -d ' \r'; }

# The probes of an ordinary user: the internet by address, by name, and over IPv6.
cat > "$WORK/wssprobe.sh" << 'PROBE'
#!/bin/bash
# wssprobe.sh SECONDS: one round about five times a second; a line each, then done.
end=$((SECONDS + $1))
while [ $SECONDS -lt $end ]; do
  if timeout 1 bash -c 'exec 3<>/dev/tcp/198.51.100.80/80' 2> /dev/null; then echo "inet ok"; else echo "inet fail"; fi
  if timeout 2 getent hosts example.org > /dev/null 2>&1; then echo "dns ok"; else echo "dns fail"; fi
  if timeout 1 bash -c 'exec 3<>/dev/tcp/2001:db8::80/80' 2> /dev/null; then echo "v6 ok"; else echo "v6 fail"; fi
  sleep 0.2
done
echo done
PROBE
$ENGINE exec -i "$APP" sh -c 'cat > /tmp/wssprobe.sh && chmod 755 /tmp/wssprobe.sh' < "$WORK/wssprobe.sh"
start_wssprobe() { $ENGINE exec --user 10001 -d "$APP" bash -c "/tmp/wssprobe.sh $1 > /tmp/wssprobe.log 2>&1"; }

# --- UDP open: the app uses UDP ---
echo "== UDP open: the app uses UDP"
ctl state > "$WORK/state.json"
[ "$(field transport < "$WORK/state.json")" = udp ] && pass "the state says the packets travel over udp (method $(field method < "$WORK/state.json"))" || fail "transport with UDP open: $(cat "$WORK/state.json")"
ctl status > "$WORK/status.txt" 2>&1
grep -q '^transport:  udp' "$WORK/status.txt" && pass "neronet-appctl status says: $(grep '^transport' "$WORK/status.txt")" || fail "status: $(cat "$WORK/status.txt")"
# What the console API shows of this device while UDP is open: direct, no reason, to the administrator and to
# the person it belongs to.
if console_says method udp 60; then
  pass "the console API shows the app's own method: $(console_ct)"
  [ "$(console_ct_owner | field method)" = udp ] && pass "and the person it belongs to sees the same: $(console_ct_owner)" || fail "the owner's view: $(console_ct_owner)"
  [ -z "$(console_ct | field udp_failed_reason)" ] && pass "with no reason for leaving UDP, because it was not left" || fail "a reason on UDP: $(console_ct)"
else
  fail "the console never showed method udp for $NODE: $(console_ct)"
fi
UDP0=$(by udpwatch udp_out)
REL0=$(by udpwatch relay_out)
GOT=$(big_echo "$PEER")
UDP1=$(by udpwatch udp_out)
REL1=$(by udpwatch relay_out)
if [ "${GOT:-0}" -ge 90000 ] && [ $((UDP1 - UDP0)) -ge 90000 ] && [ $((REL1 - REL0)) -lt 30000 ]; then
  pass "90000 bytes to $PEER and back: $((UDP1 - UDP0)) bytes left as UDP, $((REL1 - REL0)) bytes to the relays (their keepalives)"
else
  fail "with UDP open: echoed ${GOT:-0}, UDP bytes $((UDP1 - UDP0)), relay bytes $((REL1 - REL0))"
fi
ctl status | grep -q '^failed:' && fail "status shows a failed method with UDP open: $(ctl status | grep failed)" || pass "no method failed with UDP open"

# --- the stage for the leak watch: red first, then lockdown ---
echo "== a probe of an ordinary user, with the watch on the uplink"
L4=$(pk leakwatch leak4)
as_user rm -f /tmp/wssprobe.log
start_wssprobe 5
i=0
until sh_in 'tail -1 /tmp/wssprobe.log 2> /dev/null' | grep -q '^done$' || [ "$i" -ge 30 ]; do
  sleep 2
  i=$((i + 2))
done
L4B=$(pk leakwatch leak4)
[ "${L4B:-0}" -gt "${L4:-0}" ] && pass "(red first) with no kill switch the probe's packets reach the uplink and the watch counts them: leak4 $L4 -> $L4B" || fail "the watch counted nothing with no kill switch, so a zero later would prove nothing: leak4 $L4 -> $L4B"
ctl killswitch lockdown > /dev/null 2>&1
[ "$(ctl state | field kill_switch)" = armed ] && pass "the kill switch is in lockdown for everything that follows (state: armed)" || fail "kill switch state: $(ctl state)"
LEAK4_0=$(pk leakwatch leak4)
LEAK6_0=$(pk leakwatch leak6)
DNSL_0=$(pk leakwatch dnsleak)
as_user rm -f /tmp/wssprobe.log
start_wssprobe 900

# --- block UDP ---
echo "== UDP blocked inside the app's namespace"
$ENGINE exec -i "$APP" nft -f - < "$WORK/udpblock.nft" || die "the UDP block could not be installed"
i=0
while [ "$(dropped)" -eq 0 ] && [ "$i" -lt 60 ]; do
  sleep 2
  i=$((i + 2))
done
[ "$(dropped)" -gt 0 ] && pass "the block is in effect: it dropped $(dropped) UDP packets of the running tunnel within ${i}s" || die "the block dropped nothing: nothing below could be judged"

# Red first: UDP only (a forced order) cannot connect, so the relay is what makes the difference.
ctl disconnect > /dev/null 2>&1
ctl order true wireguard > /dev/null 2>&1 || fail "forcing the order failed"
T_RED=$(timed_connect)
[ "$T_RED" = failed ] && pass "(red first) forced to UDP, the app does not connect with UDP blocked: $(ctl state | field message)" || fail "forced to UDP the app connected in ${T_RED}s although UDP is blocked"
chk "the forced-UDP failure"
reach "$PEER" red && fail "the peer answered a forced-UDP app with UDP blocked" || pass "(and the peer is not reachable)"
ctl order false wireguard wireguard-wss > /dev/null 2>&1 || fail "restoring the order failed"

# --- the walk: UDP first, the relay when UDP is blocked ---
echo "== the connection order with UDP blocked"
D0=$(dropped_out)
OUT0=$(pk udpwatch udp_out)
T_WALK=$(timed_connect)
if [ "$T_WALK" = failed ]; then
  fail "the app did not connect with UDP blocked: $(ctl state)"
  die "cannot go on without a tunnel"
fi
ctl state > "$WORK/state.json"
[ "$(field transport < "$WORK/state.json")" = wss ] && [ "$(field method < "$WORK/state.json")" = wireguard-wss ] && pass "connected over wss in ${T_WALK}s (method $(field method < "$WORK/state.json"), UDP tried first and given up)" || fail "state after the walk: $(cat "$WORK/state.json")"
grep -q '"failed":{"wireguard":"no peer answered' "$WORK/state.json" && pass "the state says why UDP was left: $(sed -n 's/.*"failed":{"wireguard":"\([^"]*\)".*/\1/p' "$WORK/state.json")" || fail "the failed UDP attempt is not in the state: $(cat "$WORK/state.json")"
ctl status | grep -q '^transport:  wss' && pass "neronet-appctl status says: $(ctl status | grep '^transport')" || fail "status: $(ctl status)"
ctl status | grep -q 'UDP was left: no device answered' && pass "and why UDP was left: $(ctl status | grep '^transport' | sed 's/.*UDP was left/UDP was left/')" || fail "status has no reason for leaving UDP: $(ctl status)"
# The same, as the console API gives it: relay, and why UDP was left.
if console_says method relay 60; then
  pass "the console API shows the app's own method with UDP blocked: $(console_ct)"
  [ "$(console_ct | field udp_failed_reason)" = no_handshake ] && pass "with the reason UDP was left (no_handshake)" || fail "reason: $(console_ct)"
  [ "$(console_ct_owner | field method)" = relay ] && pass "and the person it belongs to sees relay too" || fail "the owner's view: $(console_ct_owner)"
else
  fail "the console never showed method relay for $NODE with UDP blocked: $(console_ct)"
fi
[ "$(($(dropped_out) - D0))" -gt 0 ] && pass "the UDP attempt was real: the block dropped $(($(dropped_out) - D0)) packets during the walk" || fail "the block dropped nothing during the walk"
i=0
while [ "$i" -lt 90 ] && ! reach "$PEER" wss; do
  sleep 3
  i=$((i + 3))
done
reach "$PEER" wss && pass "real TCP to $PEER over wss: $(cat "$WORK/echo.out") (reachable after ${i}s more)" || fail "the peer is not reachable over wss: $(cat "$WORK/echo.out")"
D1=$(dropped)
OUT1=$(pk udpwatch udp_out)
UDP0=$(by udpwatch udp_out)
REL0=$(by udpwatch relay_out)
GOT=$(big_echo "$PEER")
REL1=$(by udpwatch relay_out)
UDP1=$(by udpwatch udp_out)
if [ "${GOT:-0}" -ge 90000 ] && [ $((REL1 - REL0)) -ge 90000 ]; then
  pass "90000 bytes to $PEER and back over the relay: $((REL1 - REL0)) bytes to the relays' TCP port"
else
  fail "over wss: echoed ${GOT:-0}, relay bytes $((REL1 - REL0))"
fi
[ "$UDP1" = "$UDP0" ] && [ "$OUT1" = "$OUT0" ] && pass "not one UDP packet of the service left the machine over wss (udp_out stays $OUT1)" || fail "UDP left while on wss: udp_out $OUT0 -> $OUT1 -> $UDP1"
[ "$(ctl state | field kill_switch)" = armed ] && pass "the kill switch held through the walk (armed)" || fail "kill switch after the walk: $(ctl state)"

chk "the walk"
# --- the memory of the network ---
echo "== the memory of the network: restart with and without it"
MEM=/var/lib/neronet-app/transport-memory.json
# The relay is remembered once a return to UDP has failed: wait for the first try (5 s, then its 30 s window).
sleep 45 # 5 s to the first try, its 30 s window, and some margin
sh_in "test -f $MEM" && pass "after 45 s on the relay with UDP failing again, the app wrote its memory of this network ($(sh_in "stat -c '%a %s bytes' $MEM"))" || fail "no memory file"
GW=$(sh_in "ip -4 route show default" | sed -n 's/^default via \([0-9.]*\) .*/\1/p' | head -1)
if [ -n "$GW" ] && ! sh_in "grep -q '$GW' $MEM" && ! sh_in "grep -qi -e ssid -e 'mac:' -e 'ip:' $MEM"; then
  pass "the file does not name the network: no gateway address ($GW), no 'ssid', no 'mac:'"
else
  fail "the memory file names the network: $(sh_in "cat $MEM")"
fi
[ "$(sh_in "stat -c %a $MEM")" = 600 ] && pass "and it is readable by the service only (600)" || fail "mode of the memory file: $(sh_in "stat -c %a $MEM")"

# Without it: the file is removed and the service restarted. UDP is tried first, and given up after its wait.
sh_in "rm -f $MEM"
chk "removing the memory"
restart_service || fail "the service did not come back: $(phase)"
D0=$(dropped_out)
T_NOMEM=$(timed_connect)
[ "$T_NOMEM" != failed ] && pass "no memory: connected over $(transport) in ${T_NOMEM}s (UDP tried first)" || fail "no memory: the connect failed"
[ "$(($(dropped_out) - D0))" -gt 0 ] && pass "no memory: the app tried UDP (the block dropped $(($(dropped_out) - D0)) packets)" || fail "no memory and yet UDP was not tried"
sleep 45 # the relay is remembered once the first return to UDP has failed
sh_in "test -f $MEM" && pass "the relay was remembered again once UDP failed a second time" || fail "no memory file 45 s after the connect"
# With it: the same restart.
restart_service || fail "the service did not come back: $(phase)"
D0=$(dropped_out)
T_MEM=$(timed_connect)
if [ "$T_MEM" = failed ]; then
  fail "with the memory the connect failed"
else
  pass "with the memory: connected over $(transport) in ${T_MEM}s"
  ctl state | grep -q '"failed":{"wireguard"' && fail "with the memory UDP was still tried first: $(ctl state)" || pass "with the memory UDP was not tried (no failed method in the state)"
  [ "$(($(dropped_out) - D0))" -eq 0 ] && pass "and not one UDP packet was sent (the block dropped none)" || fail "with the memory the block dropped $(($(dropped_out) - D0)) UDP packets"
  if [ "$T_NOMEM" != failed ] && [ "$(secs "$T_MEM")" -lt "$(($(secs "$T_NOMEM") - 4))" ]; then
    pass "the memory skipped the UDP wait: ${T_NOMEM}s without it, ${T_MEM}s with it (the wait is 8 s)"
  else
    fail "the memory did not shorten the start: ${T_NOMEM}s without, ${T_MEM}s with"
  fi
fi

# --- the block is lifted: the app goes back to UDP by itself ---
echo "== the block is lifted"
i=0
while [ "$i" -lt 40 ] && ! reach "$PEER" before; do
  sleep 3
  i=$((i + 3))
done
reach "$PEER" before && pass "the peer is reachable over wss before the block is lifted" || fail "the peer is not reachable over wss: $(cat "$WORK/echo.out")"
sh_in 'nft delete table inet udpblock' || die "the block could not be lifted"
LIFT=$(now_ms)
if wait_transport udp 150; then
  pass "back on udp by itself, $((($(now_ms) - LIFT) / 1000)) s after the block was lifted (tries start 5 s after the move to the relay and double up to 20 s)"
else
  fail "the app is still on $(transport) 150 s after the block was lifted"
fi
ctl state > "$WORK/state.json"
[ "$(field method < "$WORK/state.json")" = wireguard ] && [ "$(field kill_switch < "$WORK/state.json")" = armed ] && pass "the state says method wireguard and the kill switch is still armed" || fail "state after the return: $(cat "$WORK/state.json")"
# And the console follows the return: udp again, with no reason left over from the relay.
if console_says method udp 60; then
  pass "after the return the console API shows udp again: $(console_ct)"
  [ -z "$(console_ct | field udp_failed_reason)" ] && pass "and no reason is left over from the time on the relay" || fail "stale reason: $(console_ct)"
else
  fail "the console still shows $(console_ct | field method) after the return to UDP: $(console_ct)"
fi
i=0
while [ "$i" -lt 60 ] && ! reach "$PEER" back; do
  sleep 3
  i=$((i + 3))
done
UDP0=$(by udpwatch udp_out)
REL0=$(by udpwatch relay_out)
GOT=$(big_echo "$PEER")
UDP1=$(by udpwatch udp_out)
REL1=$(by udpwatch relay_out)
if [ "${GOT:-0}" -ge 90000 ] && [ $((UDP1 - UDP0)) -ge 90000 ] && [ $((REL1 - REL0)) -lt 30000 ]; then
  pass "after the return 90000 bytes to $PEER went as UDP: $((UDP1 - UDP0)) bytes of UDP, $((REL1 - REL0)) bytes to the relays"
else
  fail "after the return: echoed ${GOT:-0}, UDP bytes $((UDP1 - UDP0)), relay bytes $((REL1 - REL0))"
fi
restart_service || fail "the service did not come back: $(phase)"
T_UDP=$(timed_connect)
[ "$T_UDP" != failed ] && [ "$(transport)" = udp ] && pass "the next start goes straight to udp (remembered): connected in ${T_UDP}s" || fail "after the return and a restart: ${T_UDP}, transport $(transport)"

# --- a node that declares no endpoint, behind a NAT, reaches a peer that is publicly reachable (ADR 0044) ---
echo "== a node with no endpoint to declare, behind a NAT"
# What a phone is: the node declares no UDP address (-no-endpoints; Android cannot list its interfaces), and what the
# peers see of it is the translated address of a NAT, never an address anybody declared. The NAT is the app's own
# namespace translating the source of its UDP (nftables snat to an address the interface also holds, so that the
# answers come back and are translated back by conntrack). Peers still declare their own addresses, as a public peer does.
APP_CIDR=$(sh_in 'ip -4 -o addr show dev eth0' | awk '{print $4}' | head -1)
APP_IP=${APP_CIDR%/*}
APP_BITS=${APP_CIDR#*/}
NAT_IP="${APP_IP%.*}.250"
[ "$APP_IP" != "$NAT_IP" ] || NAT_IP="${APP_IP%.*}.249"
sh_in "ip addr add $NAT_IP/$APP_BITS dev eth0" || die "the NAT address could not be added"
cat > "$WORK/natlab.nft" << NFT
table ip natlab {
  chain post {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "eth0" meta l4proto udp udp dport != 53 counter snat to $NAT_IP:40000-49999 comment "natted"
  }
}
# A NAT lets in only the answers to what was sent out: a peer that sends to the address the app used to declare gets no
# answer, as it would not reach a phone's private address.
table inet natin {
  chain in {
    type filter hook input priority -5; policy accept;
    ct state established,related accept
    iifname "eth0" meta l4proto udp udp dport != 53 counter drop comment "unsolicited"
  }
}
NFT
$ENGINE exec -i "$APP" nft -f - < "$WORK/natlab.nft" || die "the NAT could not be installed (does the kernel have nf_nat?)"
natcount() { sh_in "nft list table ip natlab" | sed -n 's/.*packets \([0-9]*\) bytes \([0-9]*\) .*comment "natted".*/\1/p' | head -1; }
nat_seen() {
  n=0
  for c in client-it client-es relay-de; do
    id=$(cid_of "$c")
    k=0
    [ -z "$id" ] || k=$($ENGINE logs "$id" 2>&1 | grep -c "$1.*$NAT_IP:" || true)
    n=$((n + k))
  done
  echo "$n"
}
PGC_EP() { $ENGINE exec "$PGC" psql -U neronet -d neronet_db -tA -c "SELECT endpoints::text FROM nodes WHERE id = '$NODE'" 2> /dev/null | tr -d ' \r\n'; }
echo "  the app's address $APP_IP is seen by its peers as $NAT_IP:40000-49999 (counter 'natted')"
DROP0=$(nat_seen "dropped")
LEARN0=$(nat_seen "learned udp path")
APPD_ARGS="$APPD_ARGS -no-endpoints"
NAT0=$(natcount)
restart_service || fail "the service did not come back: $(phase)"
# The first connect after the switch: the peers may still hold the address this node used to declare (a node whose
# declared path worked a moment ago is not given a learned one, and the console's list reaches them within a heartbeat).
T_NOEP_FIRST=$(timed_connect)
echo "  first connect after the switch, while the peers may still hold the old address: ${T_NOEP_FIRST}s over $(transport)"
i=0
until [ "$(PGC_EP)" = "[]" ] || [ "$i" -ge 40 ]; do
  sleep 2
  i=$((i + 2))
done
[ "$(PGC_EP)" = "[]" ] && pass "the console holds no endpoint for the app (nodes.endpoints is [])" || fail "the console still holds endpoints for the app: $(PGC_EP)"
# A device that declares nothing, as a new phone is: wait until no peer holds an old address or a recent declared path.
sleep 45
# The phone comes back (a restart of the service, as the system does to an app): the peers know it and hold no address of
# it. The memory of the network is cleared: the first connect above may have left "relay" in it, and a start that skips
# UDP on a remembered network is not the start this measures.
sh_in "rm -f $MEM"
restart_service || fail "the service did not come back: $(phase)"
T_NOEP=$(timed_connect)
T_NOEP_ON=$(transport)
echo "  what the peers logged about transports, and the app's own log, around that connect:"
for c in client-it client-es relay-de; do
  $ENGINE logs "$(cid_of "$c")" 2>&1 | grep '\[transport\]' | tail -4 | cut -c1-240 | sed "s/^/    $c: /"
done
sh_in 'tail -12 /tmp/appd.log' | cut -c1-240 | sed 's/^/    app: /'
if [ "$T_NOEP" = failed ]; then
  fail "the app with no endpoint did not connect: $(ctl state)"
else
  pass "the app with no endpoint to declare connected in ${T_NOEP}s over $(transport)"
fi
# The connect itself is the first handshake on whichever path answers first: UDP, learned by the peer, or a handshake a peer
# starts over the relay while this one is under way. Either is no wait; the move to UDP is checked next.
if [ "$T_NOEP" != failed ] && [ "$(secs "$T_NOEP")" -lt 5 ]; then
  pass "no 8 s wait for an address nobody can dial: connected in ${T_NOEP}s, on $T_NOEP_ON (it was 14 s before)"
else
  fail "the connect took ${T_NOEP}s, on $T_NOEP_ON (it was 14 s on the relay before the app stopped waiting for UDP)"
fi
if wait_transport udp 30; then
  pass "the app is on udp, behind the NAT, with no endpoint declared (state: $(ctl state | field transport))"
else
  fail "the app is on $(transport), not udp, with no endpoint declared"
fi
if console_says method udp 60; then
  pass "the console API shows the app's method: $(console_ct)"
else
  fail "the console shows method $(console_ct | field method), not udp, for the app with no endpoint: $(console_ct)"
fi
i=0
while [ "$i" -lt 60 ] && ! reach "$PEER" noep; do
  sleep 3
  i=$((i + 3))
done
UDP0=$(by udpwatch udp_out)
REL0=$(by udpwatch relay_out)
GOT=$(big_echo "$PEER")
UDP1=$(by udpwatch udp_out)
REL1=$(by udpwatch relay_out)
NAT1=$(natcount)
if [ "${GOT:-0}" -ge 90000 ] && [ $((UDP1 - UDP0)) -ge 90000 ] && [ $((REL1 - REL0)) -lt 30000 ]; then
  pass "90000 bytes to $PEER and back as UDP through the NAT: $((UDP1 - UDP0)) bytes of UDP, $((REL1 - REL0)) bytes to the relays"
else
  fail "no endpoint: echoed ${GOT:-0}, UDP bytes $((UDP1 - UDP0)), relay bytes $((REL1 - REL0))"
fi
[ "${NAT1:-0}" -gt "${NAT0:-0}" ] && pass "the packets really went through the NAT: $((NAT1 - NAT0)) UDP flows translated (the rule counts the first packet of each flow)" || fail "the NAT translated no flow (natted $NAT0 -> $NAT1), so the test would prove nothing"
LEARN1=$(nat_seen "learned udp path")
DROP1=$(nat_seen "dropped")
[ "$LEARN1" -gt "$LEARN0" ] && pass "the peers logged learning the NAT address of the app from an authenticated handshake ($((LEARN1 - LEARN0)) lines)" || fail "no peer logged learning $NAT_IP: learned $LEARN0 -> $LEARN1, dropped $DROP0 -> $DROP1"
echo "  lines about $NAT_IP in the peers' logs: dropped $DROP0 -> $DROP1, learned $LEARN0 -> $LEARN1"

# Back and forth: UDP blocked, the app moves to the relay; the block is lifted, the app returns to UDP by itself, and
# a peer that cannot dial it takes the path it learns.
$ENGINE exec -i "$APP" nft -f - < "$WORK/udpblock.nft" || die "the UDP block could not be installed again"
sh_in "rm -f $MEM"
restart_service || fail "the service did not come back: $(phase)"
D0=$(dropped_out)
T_NOEP_WSS=$(timed_connect)
if [ "$T_NOEP_WSS" != failed ] && [ "$(transport)" = wss ]; then
  pass "with UDP blocked the app with no endpoint connected over the relay in ${T_NOEP_WSS}s"
else
  fail "with UDP blocked the app with no endpoint: ${T_NOEP_WSS}s, transport $(transport)"
fi
# What reaching the relay costs by itself is T_MEM (a start that skips UDP on a remembered network); the 8 s wait would be
# on top of that.
if [ "$T_NOEP_WSS" != failed ] && [ "$T_MEM" != failed ] && [ "$(secs "$T_NOEP_WSS")" -le "$(($(secs "$T_MEM") + 3))" ]; then
  pass "and it did not wait 8 s for UDP: ${T_NOEP_WSS}s, against ${T_MEM}s for the relay alone"
else
  fail "it waited: ${T_NOEP_WSS}s to reach the relay, against ${T_MEM}s for the relay alone"
fi
[ "$(($(dropped_out) - D0))" -gt 0 ] && pass "UDP was still tried first: the block dropped $(($(dropped_out) - D0)) packets" || fail "UDP was not tried (the block dropped nothing)"
if console_says method relay 60; then pass "the console shows relay: $(console_ct)"; else fail "the console shows $(console_ct | field method), not relay"; fi
i=0
while [ "$i" -lt 60 ] && ! reach "$PEER" noep-wss; do
  sleep 3
  i=$((i + 3))
done
reach "$PEER" noep-wss && pass "the peer is reachable over the relay: $(cat "$WORK/echo.out")" || fail "no endpoint, on the relay: $(cat "$WORK/echo.out")"
sh_in 'nft delete table inet udpblock' || die "the block could not be lifted"
LIFT=$(now_ms)
if wait_transport udp 150; then
  pass "relay to udp: the app with no endpoint is back on udp $((($(now_ms) - LIFT) / 1000)) s after the block was lifted"
else
  fail "relay to udp: still on $(transport) 150 s after the block was lifted"
fi
if console_says method udp 60; then pass "the console shows udp again: $(console_ct)"; else fail "the console shows $(console_ct | field method) after the return"; fi
i=0
while [ "$i" -lt 60 ] && ! reach "$PEER" noep-back; do
  sleep 3
  i=$((i + 3))
done
reach "$PEER" noep-back && pass "the peer is reachable after the return: $(cat "$WORK/echo.out")" || fail "after the return: $(cat "$WORK/echo.out")"
echo "  numbers: no endpoint, behind a NAT: connect ${T_NOEP}s with UDP open (${T_NOEP_FIRST}s the first time after the switch), ${T_NOEP_WSS}s with UDP blocked"
sh_in 'nft delete table ip natlab; nft delete table inet natin' > /dev/null 2>&1 || true
sh_in "ip addr del $NAT_IP/$APP_BITS dev eth0" > /dev/null 2>&1 || true

# --- nothing leaked ---
echo "== nothing left the normal way while the path changed"
sh_in 'killall -q wssprobe.sh' || true
sleep 1
SENT=$(sh_in "grep -c -E '^(inet|dns|v6) ' /tmp/wssprobe.log" || true)
LEAK4_1=$(pk leakwatch leak4)
LEAK6_1=$(pk leakwatch leak6)
DNSL_1=$(pk leakwatch dnsleak)
echo "  the probe made ${SENT:-0} attempts, as an ordinary user, through the first connect with UDP blocked, the forced-UDP failure, two restarts and the return to UDP"
[ "${SENT:-0}" -ge 300 ] && pass "the probe ran the whole time" || fail "the probe made only ${SENT:-0} attempts"
[ "$LEAK4_1" = "$LEAK4_0" ] || echo "  destinations seen by the watch: $(sh_in 'nft list set inet leakwatch seen4' | tr -s ' 
' ' ')"
[ "$LEAK4_1" = "$LEAK4_0" ] && pass "no packet for the internet left the uplink in the clear: leak4 $LEAK4_0 -> $LEAK4_1" || fail "leak4 $LEAK4_0 -> $LEAK4_1: something left the normal way"
[ "$DNSL_1" = "$DNSL_0" ] && pass "no DNS query reached the network's own resolver: dnsleak $DNSL_0 -> $DNSL_1" || fail "dnsleak $DNSL_0 -> $DNSL_1"
[ "$LEAK6_1" = "$LEAK6_0" ] && pass "no IPv6 packet left the uplink: leak6 $LEAK6_0 -> $LEAK6_1" || fail "leak6 $LEAK6_0 -> $LEAK6_1"
sh_in "grep -c ' ok\$' /tmp/wssprobe.log" > "$WORK/probe.ok" 2>&1 || true
[ "$(tr -d ' \r\n' < "$WORK/probe.ok")" = 0 ] && pass "and not one probe of the ordinary user succeeded" || fail "a probe of the ordinary user got through: $(cat "$WORK/probe.ok")"

echo "== clean up the stage"
ctl killswitch off > /dev/null 2>&1
sh_in 'nft delete table inet udpwatch; nft delete table inet leakwatch; nft delete table inet udpblock' > /dev/null 2>&1 || true
ctl state | grep -q '"phase":"connected"' || { ctl connect > /dev/null 2>&1; wait_phase connected 90 || fail "no tunnel after the wss scenario: $(ctl state)"; }
echo "  numbers: walk with UDP blocked ${T_WALK}s, restart without the memory ${T_NOMEM}s, restart with it ${T_MEM}s, restart on UDP ${T_UDP}s"
