#!/bin/sh
# Usage: test-go.sh
#
# gofmt check, go vet, `go test ./... -race`, and the tests of the separate module in
# cmd/sovereign-security-daemon, all in golang:1.27.5. Module and build caches are named
# volumes shared between runs; the Go toolchain locks them, so parallel runs are safe.
# Exit status is non-zero if any step failed.
set -eu
. "$(dirname "$0")/engine.sh"

exec $ENGINE run --rm \
  -v "$(HOST_PATH "$REPO_ROOT"):/src" \
  -v neronet-gomod:/go/pkg/mod \
  -v neronet-gocache:/root/.cache/go-build \
  -w /src docker.io/library/golang:1.27.5 sh -c '
    rc=0
    echo "== gofmt -l (must print nothing)"
    unformatted=$(gofmt -l .)
    if [ -n "$unformatted" ]; then echo "$unformatted"; rc=1; fi
    echo "== go vet"
    go vet ./... || rc=1
    echo "== GOOS=windows: build everything we ship for it, vet the Windows app (its tests run in CI, windows-app.yml)"
    GOOS=windows go build ./pkg/... ./cmd/neronet-appd ./cmd/neronet-appctl ./cmd/neronet-windows || rc=1
    GOOS=windows go vet ./pkg/clientcore/ ./pkg/dataplane/ ./pkg/killswitch/ ./pkg/meshnode/ ./cmd/neronet-appd/ ./cmd/neronet-appctl/ || rc=1
    echo "== GOOS=windows GOARCH=arm64: the Windows kill switch builds, vets and its tests compile (they run on amd64 in CI)"
    GOOS=windows GOARCH=arm64 go build ./pkg/killswitch/ ./pkg/clientcore/ ./cmd/neronet-appd || rc=1
    GOOS=windows GOARCH=arm64 go vet ./pkg/killswitch/ || rc=1
    GOOS=windows GOARCH=arm64 go test -c -o /dev/null ./pkg/killswitch/ || rc=1
    echo "== GOOS=darwin (arm64 and amd64): build everything we ship for macOS, vet and compile the tests of the macOS app (they run in CI, macos-app.yml)"
    for arch in arm64 amd64; do
      GOOS=darwin GOARCH=$arch go build ./pkg/... ./cmd/neronet-appd ./cmd/neronet-appctl ./cmd/sovereign-node || rc=1
      GOOS=darwin GOARCH=$arch go vet ./pkg/clientcore/ ./pkg/dataplane/ ./pkg/killswitch/ ./pkg/keystore/ ./cmd/neronet-appd/ ./cmd/neronet-appctl/ || rc=1
      GOOS=darwin GOARCH=$arch go test -c -o /dev/null ./pkg/clientcore/ || rc=1
      GOOS=darwin GOARCH=$arch go test -c -o /dev/null ./pkg/dataplane/ || rc=1
    done
    echo "== GOOS=android (arm64, arm and amd64): the node of the Android app and what it is built on compile (the library itself is made by clients/android/build-aar.sh, with cgo and the NDK)"
    for arch in arm64 arm amd64; do
      GOOS=android GOARCH=$arch CGO_ENABLED=0 go build ./pkg/mobile/ ./pkg/clientcore/ ./pkg/meshnode/ ./pkg/dataplane/ ./pkg/sockmark/ ./pkg/transport/... || rc=1
    done
    echo "== go test -race (our packages)"
    go test $(go list ./... | grep -v /third_party/) -race -count=1 || rc=1
    # CI runs as an ordinary user and this container as root: tests that branch on the uid pass here and
    # fail there (clientcore did, on 25 November). Run those packages the CI way too.
    echo "== clientcore as an ordinary user"
    go test -race -c -o /usr/local/bin/clientcore.test ./pkg/clientcore/ || rc=1
    mkdir -p /tmp/ordinary && chmod 1777 /tmp/ordinary
    (cd pkg/clientcore && setpriv --reuid=1001 --regid=1001 --clear-groups       env HOME=/tmp/ordinary TMPDIR=/tmp/ordinary /usr/local/bin/clientcore.test -test.count=1) || rc=1

    echo "== awg build tag: vet and the AmneziaWG interop tests (-race)"
    go vet -tags awg ./pkg/dataplane/ ./pkg/meshnode/ ./cmd/sovereign-node/ || rc=1
    go test -tags awg ./pkg/dataplane/ ./pkg/meshnode/ ./cmd/sovereign-node/ -race -count=1 -run "AWG|Awg|SetPeers|Gateway" || rc=1
    echo "== third_party tests (no race detector)"
    go test ./third_party/... -count=1 || rc=1
    echo "== cmd/sovereign-security-daemon (own module)"
    (cd cmd/sovereign-security-daemon && go test ./... -count=1) || rc=1
    exit $rc'
