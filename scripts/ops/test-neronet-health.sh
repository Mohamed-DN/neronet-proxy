#!/bin/sh
# Dry test for neronet-health.sh: fake curl, podman, openssl and df are put first in PATH.
# Runs one all-OK case (expects exit 0) and one failing case (expects exit 1 and a FAIL line).
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CHECK="$HERE/neronet-health.sh"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/neronet-health-test.XXXXXX")
trap 'rm -rf "$WORK"' EXIT INT TERM

STUBS="$WORK/bin"
mkdir -p "$STUBS"

cat >"$STUBS/curl" <<'EOF'
#!/bin/sh
# Public check passes -w; console check does not. DNS-over-HTTPS and the public IP
# sources answer from FAKE_DNS_A and FAKE_PUBLIC_IP.
[ -n "${CURL_LOG:-}" ] && printf '%s\n' "$*" >>"$CURL_LOG"
case " $* " in
  *dns-query*) printf '{"Status":0,"Answer":[{"type":1,"data":"%s"}]}' "${FAKE_DNS_A:-192.0.2.10}" ;;
  *ipify* | *ifconfig*) printf '%s\n' "${FAKE_PUBLIC_IP:-192.0.2.10}" ;;
  *" -w "*) printf '%s' "${FAKE_PUBLIC_CODE:-200}" ;;
  *) printf '%s' '{"status":"ok","version":"4.0.0","database":"connected","valkey":"connected"}' ;;
esac
EOF

cat >"$STUBS/podman" <<'EOF'
#!/bin/sh
case "$1" in
  ps) printf '%s\n' "${FAKE_PS:-neronet-gw-gateway-1|running|Up 2 hours
neronet-gw-console-1|running|Up 2 hours (healthy)
neronet-gw-postgres-1|running|Up 2 hours (healthy)}" ;;
  exec)
    grep -q 'default_transaction_read_only = on' || exit 1
    [ "$3" = neronet-gw-postgres-1 ] || exit 1
    [ "${FAKE_DB:-}" = down ] && exit 1
    [ -z "${FAKE_DB:-}" ] || printf '%s\n' "$FAKE_DB" ;;
  port) printf '%s\n' '51830/udp -> 0.0.0.0:51820' ;;
  *) exit 1 ;;
esac
EOF

cat >"$STUBS/openssl" <<'EOF'
#!/bin/sh
# s_client prints nothing; x509 -checkend exits with FAKE_CERT_RC (0 = more than 14 days left).
[ -n "${OPENSSL_LOG:-}" ] && printf '%s\n' "$*" >>"$OPENSSL_LOG"
case "$1" in
  x509) exit "${FAKE_CERT_RC:-0}" ;;
  *) exit 0 ;;
esac
EOF

cat >"$STUBS/df" <<'EOF'
#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/fake 1000 500 %s 50%% /\n' "${FAKE_DF_AVAIL:-500}"
EOF

chmod +x "$STUBS"/curl "$STUBS"/podman "$STUBS"/openssl "$STUBS"/df

MEMINFO="$WORK/meminfo"
printf 'MemTotal:       1000 kB\nMemAvailable:    500 kB\n' >"$MEMINFO"

# udp-queues.sh reads these. Case 5 makes one too small.
export NERONET_SYSCTL_DIR="$WORK/core" NERONET_SYSCTL_CONF="$WORK/60-neronet.conf"
mkdir "$NERONET_SYSCTL_DIR"
for v in "rmem_max 67108864" "wmem_max 7340032" "rmem_default 1048576" "wmem_default 1048576"; do
  echo "${v#* }" >"$NERONET_SYSCTL_DIR/${v% *}"
done

status=0

# Case 1: everything healthy, public checks enabled -> exit 0, no FAIL lines.
out1="$WORK/ok.out"
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" NERONET_PUBLIC_URL="https://neronet.example.test" \
  NERONET_DNS_NAMES="neronet.example.test gw.neronet.example.test" \
  COMPOSE_PROJECT_NAME=neronet-gw sh "$CHECK" >"$out1" 2>&1
rc1=$?
set -e
cat "$out1"
if [ "$rc1" -ne 0 ]; then
  echo "FAIL case 1: expected exit 0, got $rc1" >&2; status=1
elif grep -q ' FAIL ' "$out1"; then
  echo "FAIL case 1: unexpected FAIL line" >&2; status=1
else
  echo "PASS case 1: all OK, exit 0"
fi

# Case 2: gateway exited, no public URL -> exit 1 and a gateway FAIL line.
out2="$WORK/fail.out"
FAILING_PS='neronet-gw-gateway-1|exited|Exited (1) 3 minutes ago
neronet-gw-console-1|running|Up 2 hours (healthy)
neronet-gw-postgres-1|running|Up 2 hours (healthy)'
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" NERONET_PUBLIC_URL='' \
  FAKE_PS="$FAILING_PS" COMPOSE_PROJECT_NAME=neronet-gw sh "$CHECK" >"$out2" 2>&1
rc2=$?
set -e
cat "$out2"
if [ "$rc2" -ne 1 ]; then
  echo "FAIL case 2: expected exit 1, got $rc2" >&2; status=1
elif ! grep -q ' FAIL gateway not running' "$out2"; then
  echo "FAIL case 2: missing gateway FAIL line" >&2; status=1
else
  echo "PASS case 2: gateway down, exit 1 with FAIL line"
fi

# Case 3: the line's public IP changed and DNS still has the old one -> FAIL public-dns.
out3="$WORK/dns.out"
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" NERONET_PUBLIC_URL='' \
  NERONET_DNS_NAMES="neronet.example.test" FAKE_DNS_A=192.0.2.10 FAKE_PUBLIC_IP=198.51.100.20 \
  COMPOSE_PROJECT_NAME=neronet-gw sh "$CHECK" >"$out3" 2>&1
rc3=$?
set -e
cat "$out3"
if [ "$rc3" -ne 1 ]; then
  echo "FAIL case 3: expected exit 1, got $rc3" >&2; status=1
elif ! grep -q ' FAIL public-dns neronet.example.test points to 192.0.2.10, this line is 198.51.100.20' "$out3"; then
  echo "FAIL case 3: missing public-dns FAIL line" >&2; status=1
else
  echo "PASS case 3: stale DNS record detected"
fi

# Case 4: a router without hairpin NAT. NERONET_PUBLIC_CONNECT_TO sends the public
# HTTP and TLS checks to the LAN proxy, keeping the public name for Host and SNI.
out4="$WORK/connect.out"
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" NERONET_PUBLIC_URL="https://neronet.example.test" \
  NERONET_PUBLIC_CONNECT_TO=10.0.0.5 CURL_LOG="$WORK/curl.log" OPENSSL_LOG="$WORK/openssl.log" \
  COMPOSE_PROJECT_NAME=neronet-gw sh "$CHECK" >"$out4" 2>&1
rc4=$?
set -e
if [ "$rc4" -ne 0 ]; then
  echo "FAIL case 4: expected exit 0, got $rc4" >&2; status=1
elif ! grep -q -- '--resolve neronet.example.test:443:10.0.0.5' "$WORK/curl.log"; then
  echo "FAIL case 4: public HTTP check did not connect to the LAN proxy" >&2; status=1
elif ! grep -q -- '-servername neronet.example.test -connect 10.0.0.5:443' "$WORK/openssl.log"; then
  echo "FAIL case 4: TLS check did not connect to the LAN proxy with the public name" >&2; status=1
else
  echo "PASS case 4: public checks go to the LAN proxy with the public name"
fi

# Case 5: a queue as small as Linux makes it -> FAIL udp-queues; "apply" raises that one and lowers none.
echo 212992 >"$NERONET_SYSCTL_DIR/rmem_default"
out5="$WORK/queues.out"
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" COMPOSE_PROJECT_NAME=neronet-gw sh "$CHECK" >"$out5" 2>&1
rc5=$?
set -e
sh "$HERE/udp-queues.sh" apply
if [ "$rc5" -ne 1 ] || ! grep -q ' FAIL udp-queues net.core.rmem_default is 212992, needs 1048576; run: sudo sh ' "$out5"; then
  echo "FAIL case 5: a small queue was not reported" >&2; cat "$out5"; status=1
elif ! sh "$HERE/udp-queues.sh" check; then
  echo "FAIL case 5: still small after apply" >&2; status=1
elif [ "$(cat "$NERONET_SYSCTL_DIR/rmem_max")" != 67108864 ] || ! grep -qx 'net.core.rmem_max = 67108864' "$NERONET_SYSCTL_CONF"; then
  echo "FAIL case 5: a larger value was lowered" >&2; status=1
else
  echo "PASS case 5: small UDP queue reported and raised, a larger one kept"
fi

# Case 6: the database answers, but something inside is wrong; then it does not answer.
out6="$WORK/database.out"
set +e
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" COMPOSE_PROJECT_NAME=neronet-gw FAKE_DB='first thing
second thing' sh "$CHECK" >"$out6" 2>&1
rc6=$?
PATH="$STUBS:$PATH" NERONET_MEMINFO="$MEMINFO" COMPOSE_PROJECT_NAME=neronet-gw FAKE_DB=down sh "$CHECK" >>"$out6" 2>&1
rc6b=$?
set -e
if [ "$rc6" -ne 1 ] || ! grep -q ' FAIL database first thing;second thing$' "$out6"; then
  echo "FAIL case 6: what the database says was not reported" >&2; cat "$out6"; status=1
elif [ "$rc6b" -ne 1 ] || ! grep -q ' FAIL database could not be asked$' "$out6"; then
  echo "FAIL case 6: a silent database was not reported" >&2; cat "$out6"; status=1
else
  echo "PASS case 6: trouble inside the database reported, a silent one too"
fi

exit "$status"
