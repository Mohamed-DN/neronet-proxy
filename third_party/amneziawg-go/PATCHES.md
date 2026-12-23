# amneziawg-go, as used by NeroNet

Upstream: https://github.com/amnezia-vpn/amneziawg-go, tag v3.1.20261116, commit
08fe3d33bbb116be09a6183d02609311b8b0c9e8, MIT (see LICENSE, Copyright WireGuard LLC). Only the
packages the gateway imports are here, without tests: conn, device, ipc, ratelimiter, replay,
rwcancel, tai64n, tun (and tun/tuntest, which the interop tests use).

## Patches

None. The race fix carried for v0.2.19 is no longer needed: upstream now keeps the header values
in atomics.

The copy stays because of `go.mod`, the one file that differs. Upstream's names programs and
transports the gateway does not use, and requiring it unchanged would bring their dependencies
into every build. The root go.mod `replace` points here, and so does the one in
clients/android/gomobile/go.mod.

## Updating

1. Copy the same packages from the new tag, without `_test.go` files, and set the tag in go.mod.
2. Run `go test -tags awg -race -count=5 ./pkg/dataplane`.
3. Raise `AWG_GO_COMMIT` in `scripts/dev/test-amneziawg.sh` and run it: it tries the official
   client programs, generation 2 included.
4. Change the tag here and in THIRD_PARTY_NOTICES.md.
