#!/bin/sh
# Room for the UDP sockets that carry the tunnels.
#
#   udp-queues.sh check         prints what is too small, one line each; exit 1 if anything is
#   sudo udp-queues.sh apply    raises what is too small, now and after a restart
#
# The engine asks for 7 MiB and gets at most *_max. The program with which rootless Podman passes a published port on
# (rootlessport) asks for nothing and gets *_default, about 208 KiB: it then drops packets whenever a transfer sends more
# than some 90 at once. Nothing is ever lowered, and larger values than these make packets wait longer, not travel faster.
set -eu

DIR=${NERONET_SYSCTL_DIR:-/proc/sys/net/core} # both for tests
CONF=${NERONET_SYSCTL_CONF:-/etc/sysctl.d/60-neronet.conf}
WANT='rmem_max 7340032
wmem_max 7340032
rmem_default 1048576
wmem_default 1048576'

small() {
	printf '%s\n' "$WANT" | while read -r name want; do
		has=$(cat "$DIR/$name" 2>/dev/null) || continue # a container does not see them
		[ "$has" -ge "$want" ] || printf 'net.core.%s is %s, needs %s\n' "$name" "$has" "$want"
	done
}

case ${1:-} in
check)
	found=$(small)
	[ -z "$found" ] && exit 0
	printf '%s\n' "$found"
	exit 1
	;;
apply)
	[ -n "$(small)" ] || exit 0
	{
		echo '# Written by NeroNet (scripts/ops/udp-queues.sh): room for the UDP sockets of the tunnels.'
		printf '%s\n' "$WANT" | while read -r name want; do
			has=$(cat "$DIR/$name")
			[ "$has" -ge "$want" ] && want=$has
			printf 'net.core.%s = %s\n' "$name" "$want"
		done
	} >"$CONF.new"
	mv "$CONF.new" "$CONF"
	sed -n 's/^net\.core\.\([a-z_]*\) = \([0-9]*\)$/\1 \2/p' "$CONF" | while read -r name want; do
		printf '%s\n' "$want" >"$DIR/$name"
	done
	;;
*)
	echo 'usage: udp-queues.sh check | apply' >&2
	exit 2
	;;
esac
