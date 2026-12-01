#!/bin/sh
# Usage: scripts/ops/test-publish-downloads.sh
#
# publish-downloads.sh writes the manifest the download page reads. This checks, with no container, that a
# Windows entry carries an honest "signed" flag (unsigned unless asked), that other platforms carry none, that
# a later run keeps the entries it does not name, and that bad arguments are refused.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
fail=0
ok() { echo "PASS: $*"; }
no() { echo "FAIL: $*"; fail=1; }
PY=$(command -v python3 || command -v python)
field() { "$PY" -I -c 'import json,sys; a={x["platform"]:x for x in json.load(open(sys.argv[1]))["apps"]}; print(a[sys.argv[2]].get(sys.argv[3], "absent"))' "$tmp/out/manifest.json" "$1" "$2"; }

printf 'msi' > a.msi
printf 'deb' > neronet-app_1.0.0_amd64.deb
sh "$here/publish-downloads.sh" out windows=a.msi@0.1.0 linux=neronet-app_1.0.0_amd64.deb@1.0.0 > /dev/null
[ "$(field windows signed)" = False ] && ok "a Windows entry with no suffix is unsigned" || no "windows default: $(field windows signed)"
[ "$(field linux signed)" = absent ] && ok "a Linux entry has no signed field" || no "linux signed: $(field linux signed)"
[ "$(field linux file)" = neronet-app_1.0.0_amd64.deb ] && ok "the .deb is listed under linux" || no "linux file"
sh "$here/publish-downloads.sh" out 'windows=a.msi@0.1.1#signed' > /dev/null
[ "$(field windows signed)" = True ] && [ "$(field windows version)" = 0.1.1 ] && ok "#signed marks the entry signed" || no "signed flag"
[ "$(field linux version)" = 1.0.0 ] && ok "an entry that is not named again is kept" || no "linux entry lost"
sum=$(sha256sum a.msi | cut -d' ' -f1)
[ "$(field windows sha256)" = "$sum" ] && [ "$(field windows size_bytes)" = 3 ] && ok "size and SHA-256 are measured" || no "measured values"
if sh "$here/publish-downloads.sh" out 'linux=neronet-app_1.0.0_amd64.deb@1.0.0#signed' > /dev/null 2>&1; then no "#signed accepted for linux"; else ok "#signed is refused for linux"; fi
exit "$fail"
