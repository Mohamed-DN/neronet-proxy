#!/bin/sh
# Usage: test-amneziawg.sh
#
# ADR 0036 and 0063, access method amneziawg: the official client programs (amneziawg-go and
# awg-quick, built from their tags) connect to the gateway with a profile in the form the
# console writes. A current client is tried with both parameter generations, and a client of
# generation 2, as an app that was never updated has, with the old profile.
#
# The container gets NET_ADMIN and /dev/net/tun for the client's interface; it has its own
# network namespace, so nothing changes on the host.
#
# The sources are pinned by commit. Bump AWG_GO_COMMIT together with the engine in
# third_party/amneziawg-go (PATCHES.md there).
set -eu
. "$(dirname "$0")/engine.sh"

AWG_GO_COMMIT=08fe3d33bbb116be09a6183d02609311b8b0c9e8     # v3.1.20261116
AWG_GO_OLD_COMMIT=1cc94272ca8e9e223a5fe76382f5880f09d3c12d # v0.2.19, generation 2
AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843  # v3.1.20260812

exec $ENGINE run --rm --cap-add NET_ADMIN --device /dev/net/tun \
  -e AWG_GO_COMMIT="$AWG_GO_COMMIT" -e AWG_GO_OLD_COMMIT="$AWG_GO_OLD_COMMIT" -e AWG_TOOLS_COMMIT="$AWG_TOOLS_COMMIT" \
  -v "$(HOST_PATH "$REPO_ROOT"):/src" \
  -v neronet-gomod:/go/pkg/mod \
  -v neronet-gocache:/root/.cache/go-build \
  -w /src docker.io/library/golang:1.27.5 sh -c '
    set -eu
    apt-get update -qq && apt-get install -qq -y --no-install-recommends iproute2 >/dev/null
    fetch() { # repository commit directory
      git init -q "$3"
      git -C "$3" fetch -q --depth 1 "https://github.com/amnezia-vpn/$1" "$2"
      git -C "$3" checkout -q FETCH_HEAD
      [ "$(git -C "$3" rev-parse HEAD)" = "$2" ]
    }
    fetch amneziawg-go "$AWG_GO_COMMIT" /opt/awg-current
    fetch amneziawg-go "$AWG_GO_OLD_COMMIT" /opt/awg-old
    fetch amneziawg-tools "$AWG_TOOLS_COMMIT" /opt/awg-tools
    mkdir -p /opt/bin
    (cd /opt/awg-current && go build -o /opt/bin/amneziawg-go-current .)
    (cd /opt/awg-old && go build -o /opt/bin/amneziawg-go-old .)
    make -s -C /opt/awg-tools/src
    cp /opt/awg-tools/src/wg /opt/bin/awg
    install -m 0755 /opt/awg-tools/src/wg-quick/linux.bash /opt/bin/awg-quick
    AWG_TOOLS=/opt/bin AWG_CURRENT=/opt/bin/amneziawg-go-current AWG_OLD=/opt/bin/amneziawg-go-old \
      go test -tags "awg awgclient" -race -count=1 -run AmneziaClientProgram -v ./pkg/dataplane/'
