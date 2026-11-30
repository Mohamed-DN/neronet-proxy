# shellcheck shell=sh
# Sourced by scripts/dev/test-app-e2e.sh --exit; not run on its own. POSIX sh.
#
# The app's direct exit (ADR 0032 addendum, ADR 0040 part B), with the real binaries: neronet-appd as
# root with a kernel interface, two real mesh nodes started as exits (relay-de, relay-fr), and a fake
# internet (198.51.100.0/24, profile-exit.compose.yml) that only the exits are attached to. inet-echo on it
# answers port 80 with the address it saw the connection come from, and its resolver knows it by name.
# A "LAN host" on the app's own network stands for the local network (the printer, the NAS).
#
# Every claim is a measurement made from inside the app's container, as an ordinary user (uid 10001, no
# service mark) unless it says root:
#
#   the source address the internet server saw, and the answer of a name only the exit's resolver knows
#   a TCP connect to the LAN host, refused while the LAN is denied and carried after `lan allow`
#   nftables counters (table inet leakwatch, postrouting) on the uplink eth0, for every packet that is not
#   the service's own (mark 0x4e45): to the internet, to the resolver of the network, over IPv6
#   all of that while a probe loop sends all the time, through two switches of exit and through the
#   death of the exit node
#   the routing table, the policy rules and resolv.conf before the exit and after clearing it
#
# Needs: pass, fail, ctl, field, sh_in, routes, driver, phase, wait_phase, reach, $WORK, $APP, $CANARY,
# $CANARY_IP, $LANHOST, $NET, $PEER, $NODE, $ENGINE, $PROJECT from test-app-e2e.sh.

echo "== exit: the whole computer through a mesh exit"
INET_ECHO=198.51.100.80
LAN_PORT=8080
SVC_MARK=0x4e45

cid_of() { $ENGINE ps -q --filter "name=^${PROJECT}[-_]$1[-_]1\$" | head -1; }
# shellcheck disable=SC2016 # a Go template, not a shell expansion
inet_ip() {
  $ENGINE inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{"\n"}}{{end}}' "$1" |
    awk '$1 ~ /exit-internet/ { print $2 }' | head -1
}
as_user() { $ENGINE exec --user 10001 "$APP" "$@"; }

# The address the internet server saw, or "none".
src_seen() {
  s=$(as_user timeout 6 bash -c "exec 3<>/dev/tcp/$INET_ECHO/80 && read -t 3 -u 3 l && echo \"\$l\"" 2> /dev/null | tr -d '\r\n ')
  echo "${s:-none}"
}
wait_src() {
  i=0
  while [ "$i" -lt "$2" ]; do
    [ "$(src_seen)" = "$1" ] && return 0
    sleep 2
    i=$((i + 2))
  done
  return 1
}
lan_seen() {
  s=$(as_user timeout 5 bash -c "exec 3<>/dev/tcp/$LANHOST_IP/$LAN_PORT && read -t 3 -u 3 l && echo \"\$l\"" 2> /dev/null | tr -d '\r\n ')
  echo "${s:-none}"
}
wait_lan() {
  i=0
  while [ "$i" -lt "$2" ]; do
    [ "$(lan_seen)" = "$1" ] && return 0
    sleep 2
    i=$((i + 2))
  done
  return 1
}
exit_status() { ctl state 2> /dev/null | field exit_status; }
# "In the netmap": exit_status says active until the data plane has been asked, then answering or not_answering.
in_netmap() { case "$(exit_status)" in active | answering | not_answering) return 0 ;; esac; return 1; }
wait_in_netmap() {
  i=0
  while [ "$i" -lt "$1" ]; do
    in_netmap && return 0
    sleep 2
    i=$((i + 2))
  done
  return 1
}
wait_exit_status() {
  i=0
  while [ "$i" -lt "$2" ]; do
    [ "$(exit_status)" = "$1" ] && return 0
    sleep 2
    i=$((i + 2))
  done
  return 1
}
# One counter of the table that watches the uplink.
count() { sh_in 'nft list table inet leakwatch' | sed -n "s/.*packets \\([0-9]*\\) bytes [0-9]* comment \"$1\".*/\\1/p" | head -1; }
rules_of_exit() { sh_in 'ip -4 rule show; ip -6 rule show' | grep -c -E 'lookup 17999|suppress_prefixlength'; }

# --- the stage: a server on the local network, and the watch on the uplink ---
$ENGINE run -d --name "$LANHOST" --network "$NET" docker.io/library/node:22 node -e "require('net').createServer(function (s) { s.end('lan-ok\n'); }).listen($LAN_PORT, '0.0.0.0')" > /dev/null || die "starting the LAN host failed"
LANHOST_IP=$($ENGINE inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$LANHOST")
[ -n "$LANHOST_IP" ] || die "the LAN host has no address"
LAN_CIDR=$(sh_in 'ip -4 route show dev eth0 scope link' | head -1 | cut -d' ' -f1)
[ -n "$LAN_CIDR" ] || die "the app's container has no local network route"
EXA_CID=$(cid_of relay-de)
EXB_CID=$(cid_of relay-fr)
EXA_INET=$(inet_ip "$EXA_CID")
EXB_INET=$(inet_ip "$EXB_CID")
[ -n "$EXA_INET" ] && [ -n "$EXB_INET" ] && [ "$EXA_INET" != "$EXB_INET" ] || die "the exits are not on the fake internet: relay-de '$EXA_INET' relay-fr '$EXB_INET'"
echo "  local network $LAN_CIDR with the LAN host $LANHOST_IP:$LAN_PORT; exits: relay-de at $EXA_INET, relay-fr at $EXB_INET; internet server $INET_ECHO"

cat > "$WORK/leakwatch.nft" << NFT
table inet leakwatch {
  chain post {
    type filter hook postrouting priority 100; policy accept;
    oifname "eth0" meta mark != $SVC_MARK ip daddr $CANARY_IP counter comment "dnsleak"
    oifname "eth0" meta mark != $SVC_MARK ip daddr $LANHOST_IP counter comment "lan"
    oifname "eth0" meta mark != $SVC_MARK ip daddr != $LAN_CIDR counter comment "leak4"
    oifname "eth0" meta mark != $SVC_MARK ip6 daddr != { fe80::/10, ff02::/16 } counter comment "leak6"
    oifname "eth0" meta mark != $SVC_MARK counter comment "anyunmarked"
  }
}
NFT
$ENGINE exec -i "$APP" nft -f - < "$WORK/leakwatch.nft" || die "the counters on the uplink could not be installed"

# The probes of every kind, sent all the time by an ordinary user: the internet server, the LAN host, a name
# only the exit's resolver knows, an unknown name, and an IPv6 address.
cat > "$WORK/probe.sh" << 'PROBE'
#!/bin/bash
# probe.sh SECONDS LANHOST_IP: one round of every kind about five times a second; a line each.
end=$((SECONDS + $1))
while [ $SECONDS -lt $end ]; do
  if timeout 1 bash -c 'exec 3<>/dev/tcp/198.51.100.80/80' 2> /dev/null; then echo "inet ok"; else echo "inet fail"; fi
  if timeout 1 bash -c "exec 3<>/dev/tcp/$2/8080" 2> /dev/null; then echo "lan ok"; else echo "lan fail"; fi
  if timeout 2 getent hosts inet-echo > /dev/null 2>&1; then echo "dns ok"; else echo "dns fail"; fi
  if timeout 1 bash -c 'exec 3<>/dev/tcp/2001:db8::80/80' 2> /dev/null; then echo "v6 ok"; else echo "v6 fail"; fi
  sleep 0.2
done
echo done
PROBE
$ENGINE exec -i "$APP" sh -c 'cat > /tmp/probe.sh && chmod 755 /tmp/probe.sh' < "$WORK/probe.sh"
start_probe() { $ENGINE exec --user 10001 -d "$APP" bash -c "/tmp/probe.sh $1 $LANHOST_IP > /tmp/probe.log 2>&1"; }
wait_probe() {
  i=0
  while [ "$i" -lt "$1" ]; do
    sh_in 'tail -1 /tmp/probe.log 2> /dev/null' | grep -q '^done$' && return 0
    sleep 2
    i=$((i + 2))
  done
  return 1
}
probe_ok() { sh_in "grep -c '^$1 ok' /tmp/probe.log" || true; }

# --- the person may choose, and what is offered ---
driver selfservice > "$WORK/selfservice.json" || fail "the organisation's exit policy could not be set"
ctl exits > "$WORK/exits.json" 2>&1 || fail "listing the exits failed: $(cat "$WORK/exits.json")"
grep -q '"can_choose":true' "$WORK/exits.json" && pass "the person may choose an exit (the organisation allows its owners)" || fail "exits: $(cat "$WORK/exits.json")"
# The nodes are named by the console, not by their container: the overlay address each one logged says which is which.
vip_in_logs() { $ENGINE logs "$1" 2>&1 | sed -n 's/.*Assigned Overlay VIP: \([0-9.]*\) .*/\1/p' | tail -1; }
driver peers "$NODE" > "$WORK/peers.txt"
XA=$(awk -v v="$(vip_in_logs "$EXA_CID")" '$2 == v { print $1 }' "$WORK/peers.txt")
XB=$(awk -v v="$(vip_in_logs "$EXB_CID")" '$2 == v { print $1 }' "$WORK/peers.txt")
# A peer that is not an exit: the exits are stopped and moved around below, the mesh checks need one that stays.
PEERX=$(awk -v a="$XA" -v b="$XB" '$1 != a && $1 != b { print $2; exit }' "$WORK/peers.txt")
[ -n "$PEERX" ] || die "no mesh peer besides the two exits"
EXA_VIP=$(vip_in_logs "$EXA_CID")
if [ -n "$XA" ] && [ -n "$XB" ] && grep -q "\"node_id\":\"$XA\"" "$WORK/exits.json" && grep -q "\"node_id\":\"$XB\"" "$WORK/exits.json"; then
  pass "the console offers both exits: relay-de is $XA, relay-fr is $XB"
else
  fail "the exits are not offered: relay-de '$XA' relay-fr '$XB' in $(cat "$WORK/exits.json")"
  die "cannot go on without two exits"
fi
ctl killswitch auto > /dev/null 2>&1
ctl state > "$WORK/state.json"
[ "$(field kill_switch < "$WORK/state.json")" != armed ] && pass "with no exit the automatic kill switch is not armed" || fail "armed with no exit: $(cat "$WORK/state.json")"
routes > "$WORK/routes.noexit"
sh_in 'cat /etc/resolv.conf' > "$WORK/resolv.noexit"

# --- red first: without an exit the watch sees packets leave, and the LAN is open ---
L4=$(count leak4)
start_probe 6
wait_probe 30 || fail "the baseline probe did not finish"
L4B=$(count leak4)
if [ "${L4B:-0}" -gt "${L4:-0}" ]; then
  pass "(red first) with no exit the probe's packets reach the uplink and the watch counts them: leak4 $L4 -> $L4B"
else
  fail "the watch counted nothing with no exit, so a zero later would prove nothing: leak4 $L4 -> $L4B"
fi
[ "$(lan_seen)" = lan-ok ] && pass "with no exit the LAN host answers: $(lan_seen)" || fail "the LAN host does not answer with no exit"
[ "$(src_seen)" = none ] && pass "with no exit the internet server is out of reach" || fail "the internet server answered with no exit: $(src_seen)"
sh_in 'getent hosts inet-echo' > "$WORK/dns.noexit" 2>&1 || true
grep -q '^203.0.113.80' "$WORK/dns.noexit" && pass "with no exit names go to the network's own resolver (the canary says 203.0.113.80)" || fail "dns with no exit: $(cat "$WORK/dns.noexit")"

# --- choose an exit ---
echo "== choose relay-de (by its node id)"
CANARY_Q0=$($ENGINE logs "$CANARY" 2>&1 | grep -c 'Q inet-echo' || true)
ctl exit "$XA" > "$WORK/exit.out" 2>&1 && pass "the app chose relay-de" || fail "choosing relay-de failed: $(cat "$WORK/exit.out")"
wait_in_netmap 90 && pass "the exit is in the netmap (exit_status $(exit_status))" || fail "the exit never became active: $(ctl state)"
# A live exit completes a WireGuard handshake with the app: answering, not only "in the netmap".
wait_exit_status answering 90 && pass "the exit answers: it completed a WireGuard handshake (exit_status answering)" || fail "the exit never answered: $(ctl state)"
ctl status | grep -q '^exit: .*(answering: ' && pass "neronet-appctl status says: $(ctl status | grep '^exit:')" || fail "status: $(ctl status)"
if console_says exit_state answering 60; then
  pass "the console API shows the exit as answering: $(console_ct)"
  [ "$(console_ct_owner | field exit_state)" = answering ] && pass "and the person it belongs to sees the same" || fail "the owner's view: $(console_ct_owner)"
else
  fail "the console never showed exit_state answering: $(console_ct)"
fi
ctl state > "$WORK/state.json"
[ "$(field exit_node_id < "$WORK/state.json")" = "$XA" ] && pass "the state names the exit: $(field exit < "$WORK/state.json") ($XA)" || fail "state: $(cat "$WORK/state.json")"
[ "$(field kill_switch < "$WORK/state.json")" = armed ] && pass "the automatic kill switch armed itself with the exit" || fail "kill switch with an exit: $(cat "$WORK/state.json")"
[ "$(rules_of_exit)" -ge 4 ] && pass "policy rules in place: $(sh_in 'ip -4 rule show' | grep -E '17000|17001' | tr -s ' ' | tr '\n' ';')" || fail "no policy rules: $(sh_in 'ip rule show' | tr '\n' ';')"
sh_in 'ip -4 route show table 17999' | grep -q '^default dev nero0' && pass "table 17999 sends the default into nero0" || fail "table 17999: $(sh_in 'ip -4 route show table 17999')"
routes > "$WORK/routes.exit"
diff "$WORK/routes.noexit" "$WORK/routes.exit" > /dev/null && pass "the main table is untouched, the decoy route included" || fail "the main table changed: $(diff "$WORK/routes.noexit" "$WORK/routes.exit" | tr '\n' ';')"
wait_src "$EXA_INET" 60 && pass "the internet server sees the exit's address: $(src_seen) (relay-de is $EXA_INET)" || fail "the internet server saw $(src_seen), not $EXA_INET"
[ "$(src_seen)" != "$(sh_in 'ip -4 -o addr show dev eth0' | sed -n 's/.* inet \([0-9.]*\)\/.*/\1/p' | head -1)" ] && pass "and it is not the app's own address" || fail "the app's own address was seen"
sh_in 'cat /etc/resolv.conf' > "$WORK/resolv.exit"
[ "$(grep '^nameserver' "$WORK/resolv.exit" | head -1)" = "nameserver 100.100.100.100" ] && pass "the exit's resolver is the first nameserver" || fail "resolv.conf: $(tr '\n' ';' < "$WORK/resolv.exit")"
sh_in 'getent hosts inet-echo' > "$WORK/dns.exit" 2>&1 || true
if grep -q "^$INET_ECHO" "$WORK/dns.exit"; then
  pass "DNS through the exit: inet-echo resolves to $INET_ECHO, a name only the exit's resolver knows"
else
  fail "DNS through the exit: $(cat "$WORK/dns.exit")"
fi
CANARY_Q1=$($ENGINE logs "$CANARY" 2>&1 | grep -c 'Q inet-echo' || true)
[ "$CANARY_Q1" = "$CANARY_Q0" ] && pass "the network's own resolver was not asked" || fail "the network's resolver saw inet-echo during the exit ($CANARY_Q0 -> $CANARY_Q1)"
if sh_in 'getent hosts example.org' > "$WORK/dns.org" 2>&1; then pass "an outside name resolves through the exit too: $(cut -d' ' -f1 "$WORK/dns.org" | head -1)"; else echo "NOTE: example.org did not resolve through the exit's resolver (the fake internet has no such name): $(cat "$WORK/dns.org")"; fi
reach "$PEERX" exit && pass "the mesh peer $PEERX is still reachable with the exit on: $(cat "$WORK/echo.out")" || fail "the peer $PEERX is not reachable with the exit on: $(cat "$WORK/echo.out")"

echo "== the app's own local network"
LAN0=$(count lan)
[ "$(lan_seen)" = none ] && pass "LAN denied (the default): the LAN host $LANHOST_IP is refused" || fail "the LAN host answered while the LAN is denied"
sleep 2
LAN1=$(count lan)
[ "$LAN1" = "$LAN0" ] && pass "and no packet for it reached the uplink (counter lan $LAN0 -> $LAN1; it counted $LAN0 before the exit, with no kill switch)" || fail "packets for the LAN host reached the uplink while denied: $LAN0 -> $LAN1"
ctl lan allow > "$WORK/lan.out" 2>&1 && pass "lan allow accepted" || fail "lan allow failed: $(cat "$WORK/lan.out")"
if wait_lan lan-ok 40; then pass "LAN allowed: the LAN host answers ($(lan_seen))"; else fail "the LAN host does not answer after lan allow"; fi
ctl state | grep -q '"allow_lan":true' && pass "the state says the LAN is allowed" || fail "allow_lan missing from the state: $(ctl state)"
[ "$(count lan)" -gt 0 ] && pass "its packets left through the uplink, as asked (counter lan $(count lan))" || fail "no LAN packet counted after lan allow"
[ "$(src_seen)" = "$EXA_INET" ] && pass "the internet is still reached through the exit with the LAN open" || fail "with the LAN open the internet was seen as $(src_seen)"
ctl lan deny > /dev/null 2>&1
if wait_lan none 40; then pass "lan deny: the LAN host is refused again"; else fail "the LAN host still answers after lan deny"; fi

echo "== nothing leaves the normal way: two switches of exit and the death of an exit"
LEAK4_0=$(count leak4)
LEAK6_0=$(count leak6)
DNSL_0=$(count dnsleak)
sh_in 'rm -f /tmp/probe.log'
# Long enough to cover the death of the exit and the wait until the app says it does not answer (about 6 minutes).
start_probe 700
sleep 4
ctl exit "$XB" > "$WORK/exit.out" 2>&1 && pass "switched to relay-fr without coming down" || fail "switching to relay-fr failed: $(cat "$WORK/exit.out")"
wait_src "$EXB_INET" 60 && pass "the internet server now sees relay-fr: $(src_seen)" || fail "after the switch the internet server saw $(src_seen), not $EXB_INET"
[ "$(ctl state | field kill_switch)" = armed ] && pass "the kill switch stayed armed through the switch" || fail "kill switch after the switch: $(ctl state)"
ctl exit "$XA" > /dev/null 2>&1
wait_src "$EXA_INET" 60 && pass "and back to relay-de: $(src_seen)" || fail "after the second switch the internet server saw $(src_seen)"
OKS_UP=$(probe_ok inet)
echo "  the probe got through to the internet $OKS_UP times while the exits were up"
# The exit dies.
$ENGINE stop -t 1 "$EXA_CID" > /dev/null 2>&1 || fail "stopping relay-de failed"
echo "  relay-de stopped"
as_user sh -c 'echo mark_stopped >> /tmp/probe.log'
OKS_AT_STOP=$(probe_ok inet)
# The console keeps a stopped node as a peer (a node leaves the netmap when it is removed or quarantined, not
# when its heartbeat stops), so the exit stays in the netmap. What says it is dead is the data plane: no WireGuard
# handshake with it for three minutes. What matters first is that nothing leaves while the exit is dead; the
# probe keeps sending through 45 s, longer than a keepalive.
echo "  holding for 45 s with the exit dead, the probe still sending..."
sleep 45
XS=$(exit_status)
case "$XS" in
  active | waiting | answering | not_answering) pass "exit_status 45 s after the exit stopped: $XS (the last handshake is still recent, or already not)" ;;
  *) fail "exit_status with the exit stopped: '$XS' $(ctl state)" ;;
esac
ctl state > "$WORK/state.json"
[ "$(field kill_switch < "$WORK/state.json")" = armed ] && pass "the kill switch still holds with the exit dead" || fail "kill switch with the exit dead: $(cat "$WORK/state.json")"
[ "$(rules_of_exit)" -ge 4 ] && pass "the routes into the tunnel stay while the exit is gone" || fail "the routes were removed with the exit dead"
[ "$(src_seen)" = none ] && pass "the internet server is out of reach with the exit dead (nothing falls back to the open network)" || fail "the internet answered with the exit dead: $(src_seen)"
OKS_DEAD=$(probe_ok inet)
[ "$OKS_DEAD" = "$OKS_AT_STOP" ] && pass "not one probe got through between the exit's death and now" || fail "probes reached the internet after the exit died: $OKS_AT_STOP -> $OKS_DEAD"
# The exit does not answer: after three minutes without a handshake the app says so, and so does the console.
# The last handshake was at most two minutes before the stop (WireGuard rekeys every two), so five minutes are
# more than enough; the probe goes on sending through all of it.
if wait_exit_status not_answering 300; then
  pass "the exit is dead and the app says it does not answer (exit_status not_answering)"
else
  fail "exit_status never became not_answering with the exit stopped: $(ctl state)"
fi
ctl status | grep -q '^exit: .*(not answering: ' && pass "neronet-appctl status says: $(ctl status | grep '^exit:')" || fail "status: $(ctl status)"
if console_says exit_state not_answering 60; then
  pass "the console API shows the exit as not_answering: $(console_ct)"
  [ "$(console_ct_owner | field exit_state)" = not_answering ] && pass "and the person it belongs to sees the same" || fail "the owner's view: $(console_ct_owner)"
else
  fail "the console never showed exit_state not_answering: $(console_ct)"
fi
[ "$(src_seen)" = none ] && pass "and still nothing falls back to the open network (the internet server is out of reach)" || fail "the internet answered with the exit dead: $(src_seen)"
# The second exit takes over, without the person restarting anything.
ctl exit "$XB" > /dev/null 2>&1
wait_exit_status answering 120 && pass "choosing the other exit while one is dead works: it answers (relay-fr)" || fail "exit_status after moving to relay-fr: $(ctl state)"
console_says exit_state answering 60 && pass "and the console API follows: exit_state answering" || fail "the console API after the move: $(console_ct)"
wait_src "$EXB_INET" 60 && pass "traffic leaves through relay-fr again: $(src_seen)" || fail "after moving to relay-fr the internet server saw $(src_seen)"
as_user sh -c 'echo mark_rescued >> /tmp/probe.log'
sh_in 'killall -q probe.sh' || true
sleep 1
LEAK4_1=$(count leak4)
LEAK6_1=$(count leak6)
DNSL_1=$(count dnsleak)
SENT=$(sh_in "grep -c -E '^(inet|lan|dns|v6) ' /tmp/probe.log" || true)
echo "  the probe sent ${SENT:-0} attempts over $((SENT / 4)) rounds from an ordinary user"
[ "$LEAK4_1" = "$LEAK4_0" ] && pass "no packet for the internet left the uplink in the clear: leak4 $LEAK4_0 -> $LEAK4_1" || fail "leak4 $LEAK4_0 -> $LEAK4_1: something left the normal way"
[ "$DNSL_1" = "$DNSL_0" ] && pass "no DNS query reached the network's own resolver: dnsleak $DNSL_0 -> $DNSL_1" || fail "dnsleak $DNSL_0 -> $DNSL_1"
[ "$LEAK6_1" = "$LEAK6_0" ] && pass "no IPv6 packet left the uplink: leak6 $LEAK6_0 -> $LEAK6_1" || fail "leak6 $LEAK6_0 -> $LEAK6_1"
echo "  (the LAN counter is $(count lan): only what lan allow let through)"

echo "== IPv6"
{
  echo "container has IPv6: $(sh_in 'cat /proc/sys/net/ipv6/conf/all/disable_ipv6' | sed 's/^0$/yes/;s/^1$/no (disabled)/')"
  echo "ip -6 rules: $(sh_in 'ip -6 rule show' | grep -E '17000|17001' | tr -s ' ' | tr '\n' ';')"
  echo "ip -6 table 17999: $(sh_in 'ip -6 route show table 17999' | tr '\n' ';')"
  echo "state message: $(ctl state | field message)"
} > "$WORK/v6.txt"
sed 's/^/  /' "$WORK/v6.txt"
if sh_in 'ip -6 route show table 17999' | grep -q '^default dev nero0'; then
  pass "IPv6: the default route is installed into the tunnel as well (recorded: $(sed -n 1p "$WORK/v6.txt"))"
  [ "$(as_user timeout 3 bash -c 'exec 3<>/dev/tcp/2001:db8::80/80' > /dev/null 2>&1 && echo open || echo none)" = none ] && pass "IPv6 to a documentation address goes nowhere (the exits carry IPv4 only here) and nothing leaves the uplink" || fail "an IPv6 connection to 2001:db8::80 completed"
else
  if [ "$(ctl state | field phase)" = connected ]; then pass "IPv6: no default route was installed and the tunnel is up (recorded: $(sed -n 1p "$WORK/v6.txt"))"; else fail "IPv6 refused and the tunnel is not up: $(cat "$WORK/v6.txt")"; fi
fi

echo "== clear the exit"
ctl exit "" > "$WORK/exit.out" 2>&1 && pass "the exit was cleared" || fail "clearing the exit failed: $(cat "$WORK/exit.out")"
ctl state > "$WORK/state.json"
[ -z "$(field exit < "$WORK/state.json")" ] && [ -z "$(exit_status)" ] && pass "the state has no exit" || fail "state after clearing: $(cat "$WORK/state.json")"
[ "$(field kill_switch < "$WORK/state.json")" != armed ] && pass "the automatic kill switch disarmed itself" || fail "still armed after clearing"
[ "$(rules_of_exit)" = 0 ] && pass "no policy rule of the exit is left" || fail "rules left: $(sh_in 'ip rule show' | tr '\n' ';')"
[ -z "$(sh_in 'ip -4 route show table 17999; ip -6 route show table 17999')" ] && pass "table 17999 is empty" || fail "table 17999 is not empty"
routes > "$WORK/routes.cleared"
diff "$WORK/routes.noexit" "$WORK/routes.cleared" > /dev/null && pass "the routing table is as it was before the exit" || fail "routes after clearing: $(diff "$WORK/routes.noexit" "$WORK/routes.cleared" | tr '\n' ';')"
[ "$(src_seen)" = none ] && pass "the internet server is out of reach again: traffic is on the normal route" || fail "the internet server still answers: $(src_seen)"
sh_in 'cat /etc/resolv.conf' > "$WORK/resolv.cleared"
diff "$WORK/resolv.noexit" "$WORK/resolv.cleared" > /dev/null && pass "resolv.conf is as it was before the exit" || fail "resolv.conf changed: $(diff "$WORK/resolv.noexit" "$WORK/resolv.cleared" | tr '\n' ';')"
sh_in 'getent hosts inet-echo' > "$WORK/dns.cleared" 2>&1 || true
grep -q '^203.0.113.80' "$WORK/dns.cleared" && pass "DNS is the network's own again: inet-echo is answered by the canary" || fail "dns after clearing: $(cat "$WORK/dns.cleared")"
$ENGINE logs "$CANARY" 2>&1 | grep -c 'Q inet-echo' | grep -qv "^$CANARY_Q0\$" && pass "(and the canary did see the name)" || fail "the canary never saw inet-echo after clearing"
[ "$(lan_seen)" = lan-ok ] && pass "the LAN host answers as before" || fail "the LAN host does not answer after clearing"
sh_in 'nft list table inet neronet-app' > /dev/null 2>&1 && fail "the kill switch table is still there after clearing" || pass "no kill switch table is left"
reach "$PEERX" cleared && pass "the mesh peer $PEERX is reachable: $(cat "$WORK/echo.out")" || fail "the peer $PEERX is not reachable after clearing: $(cat "$WORK/echo.out")"
L4C=$(count leak4)
start_probe 3
wait_probe 20 || true
[ "$(count leak4)" -gt "$L4C" ] && pass "(and the watch counts again: packets leave the normal way now that there is no exit)" || fail "the watch counted nothing after clearing"

sh_in 'nft delete table inet leakwatch' || true
# relay-de was stopped above: it is started again, and the next steps wait until it is back.
$ENGINE start "$EXA_CID" > /dev/null 2>&1 || fail "starting relay-de again failed"
i=0
until reach "$EXA_VIP" back || [ "$i" -ge 180 ]; do
  sleep 3
  i=$((i + 3))
done
reach "$EXA_VIP" back && pass "relay-de is back and reachable at $EXA_VIP: $(cat "$WORK/echo.out")" || fail "relay-de is not reachable after it was started again"
