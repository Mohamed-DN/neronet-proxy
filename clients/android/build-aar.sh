#!/usr/bin/env bash
# Builds the Go node of the app (pkg/mobile, ADR 0040 Android addendum) as an Android library with gomobile,
# inside a rootless Podman container, and writes clients/android/app/libs/neronet-mobile.aar.
# The library is a build output: it is never committed (clients/android/.gitignore).
#
# Usage: clients/android/build-aar.sh            (build.sh runs it first, so a normal build needs nothing else)
#
# Everything the library is made of is pinned:
#   - the container image is build.sh's (JDK 17 and the Android SDK), at the same tag;
#   - Go is the version go.mod names, downloaded from go.dev and checked against the SHA-256 below before it is unpacked;
#   - the NDK is the version below, installed by sdkmanager (which checks Google's own checksums);
#   - gomobile and the code it binds are the versions clients/android/gomobile/go.mod and go.sum name.
# The tests of the bound package run first, in that module, so that they run on the versions that are shipped.
set -euo pipefail

IMAGE="docker.io/mobiledevops/android-sdk-image:34.0.1"
GO_VERSION="1.26.11"
GO_SHA256="9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec"
NDK_VERSION="27.2.12479018" # r27c
# Android 8.0 is the app's minSdk. Only the ABIs that matter: 64-bit Arm (nearly every phone) and x86_64 (the CI
# emulator). A 32-bit Arm phone gets no library and says "not available" on the NeroNet screen; its profile mode is
# the WireGuard library's and works as before. One ABI less is 12.7 MB of native code less in the APK.
TARGETS="android/arm64,android/amd64"
ANDROID_API=26

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && (pwd -W 2>/dev/null || pwd))"
OUT_DIR="$HERE/app/libs"
export MSYS_NO_PATHCONV=1

mkdir -p "$OUT_DIR"
echo "Image: $IMAGE"
echo "Go $GO_VERSION, NDK $NDK_VERSION, targets $TARGETS"
podman run --rm \
  -v "$REPO:/w" \
  -v "nn-android-gotool:/cache/go" \
  -v "nn-android-ndk:/cache/ndk" \
  -v "nn-android-gomod:/cache/gopath" \
  -v "nn-android-gocache:/cache/gocache" \
  -e GOPATH=/cache/gopath -e GOCACHE=/cache/gocache \
  -e "GO_VERSION=$GO_VERSION" -e "GO_SHA256=$GO_SHA256" -e "NDK_VERSION=$NDK_VERSION" \
  -e "TARGETS=$TARGETS" -e "ANDROID_API=$ANDROID_API" \
  -w /w/clients/android/gomobile \
  --entrypoint /bin/bash \
  "$IMAGE" \
  -c 'set -euo pipefail
      export ANDROID_HOME=/opt/android-sdk-linux ANDROID_SDK_ROOT=/opt/android-sdk-linux
      if [ ! -x "/cache/go/$GO_VERSION/go/bin/go" ]; then
        mkdir -p "/cache/go/$GO_VERSION"
        curl -fsSL -o /tmp/go.tgz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"
        echo "$GO_SHA256  /tmp/go.tgz" | sha256sum -c -
        tar -C "/cache/go/$GO_VERSION" -xzf /tmp/go.tgz
        rm -f /tmp/go.tgz
      fi
      export PATH="/cache/go/$GO_VERSION/go/bin:$PATH" GOTOOLCHAIN=local GOFLAGS=-mod=readonly
      go version
      if [ ! -d "/cache/ndk/ndk/$NDK_VERSION" ]; then
        yes | "$ANDROID_HOME/cmdline-tools/bin/sdkmanager" --sdk_root=/cache/ndk --licenses >/dev/null 2>&1 || true
        "$ANDROID_HOME/cmdline-tools/bin/sdkmanager" --sdk_root=/cache/ndk "ndk;$NDK_VERSION" >/dev/null
      fi
      yes | "$ANDROID_HOME/cmdline-tools/bin/sdkmanager" --sdk_root="$ANDROID_HOME" --licenses >/dev/null 2>&1 || true
      "$ANDROID_HOME/cmdline-tools/bin/sdkmanager" --sdk_root="$ANDROID_HOME" "platforms;android-35" >/dev/null
      export ANDROID_NDK_HOME="/cache/ndk/ndk/$NDK_VERSION"
      echo "== tests of the bound package, on the versions that ship"
      go test -count=1 github.com/sovereign/proxy/v4/pkg/mobile github.com/sovereign/proxy/v4/pkg/sockmark
      echo "== gomobile bind"
      export CGO_ENABLED=1
      mkdir -p /tmp/gobin
      go build -o /tmp/gobin/gobind golang.org/x/mobile/cmd/gobind
      export PATH="/tmp/gobin:$PATH"
      go tool gomobile init
      go tool gomobile bind -target="$TARGETS" -androidapi "$ANDROID_API" -javapkg com.darknero.neronet \
        -trimpath -ldflags="-s -w" -o /w/clients/android/app/libs/neronet-mobile.aar \
        github.com/sovereign/proxy/v4/pkg/mobile'

AAR="$OUT_DIR/neronet-mobile.aar"
echo
ls -l "$AAR" | awk '{ printf "AAR: %s\nSize: %.1f MB (%d bytes)\n", $9, $5/1048576, $5 }'
unzip -l "$AAR" | grep -E 'jni/|classes.jar' || true
