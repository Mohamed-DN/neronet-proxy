#!/bin/sh
# Builds the .deb of neronet-desk: the program, its entry in the menu ("Share this screen") and its icon.
#
#   scripts/dev/build-neronet-desk-deb.sh <version> [amd64|arm64] [output directory]
#
# Needs Go and dpkg-deb. The package starts nothing: the person opens it when they want to share.
set -eu
cd "$(dirname "$0")/../.."
VERSION=${1:?usage: $0 <version> [arch] [output directory]}
ARCH=${2:-amd64}
OUT=${3:-dist/desk-deb}
mkdir -p "$OUT"
P=$(mktemp -d)
trap 'rm -rf "$P"' EXIT

mkdir -p "$P/DEBIAN" "$P/usr/bin" "$P/usr/share/applications" "$P/usr/share/icons/hicolor/scalable/apps" "$P/usr/share/doc/neronet-desk"
CGO_ENABLED=0 GOOS=linux GOARCH=$ARCH go build -trimpath -ldflags='-s -w' -o "$P/usr/bin/neronet-desk" ./cmd/neronet-desk
install -m 0644 packaging/linux-desk/neronet-desk.desktop "$P/usr/share/applications/neronet-desk.desktop"
install -m 0644 console/frontend/public/brand/app-icon.svg "$P/usr/share/icons/hicolor/scalable/apps/neronet-desk.svg"
install -m 0644 docs/en/remote-desktop.md "$P/usr/share/doc/neronet-desk/README.md"
cat > "$P/usr/share/doc/neronet-desk/copyright" <<'EOF'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: neronet-desk

Files: *
Copyright: not named in the repository; see the LICENSE file (AGPL-3.0)
License: AGPL-3
 On Debian systems, the complete text of the GNU Affero General Public
 License version 3 can be found in /usr/share/common-licenses/AGPL-3.
Comment: The program carries noVNC, under the MPL-2.0; see pkg/desk/web in the
 source.
EOF
cat > "$P/DEBIAN/control" <<EOF
Package: neronet-desk
Version: $VERSION
Architecture: $ARCH
Maintainer: NeroNet <noreply@example.invalid>
Section: net
Priority: optional
Installed-Size: $(du -sk --exclude=DEBIAN "$P" | cut -f1)
Depends: zenity
Recommends: x11vnc, wayvnc
Suggests: neronet-app, tigervnc-wayland-server
Description: Share this computer's screen through NeroNet
 Lets the people named in the NeroNet console see and use this computer in
 their browser, after a yes at the screen. It is open only while its window is.
EOF
find "$P" -type d -exec chmod 0755 {} +
dpkg-deb --root-owner-group --build "$P" "$OUT/neronet-desk_${VERSION}_$ARCH.deb"
