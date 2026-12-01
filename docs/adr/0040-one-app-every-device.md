# ADR 0040: One NeroNet app for every device, on one shared core

Status: accepted (design). 23 November 2026.

## Context

The add-device flow sends people to the stock WireGuard app. Today that is the honest default: on
Windows our client is a command-line profile runner that has never been run on a real Windows
machine, on macOS it is a daemon with no interface, on Linux a command-line package, and Android has
a real app that is still a profile client (ADR 0035, phase A). There is no iOS app. A stock app is
one UDP endpoint: no fallback when a network blocks UDP, no exit picker, no direct path between two
devices (everything crosses the gateway), no NeroDrop, no policy or connection state in the app.

Four codebases doing the same job separately is the reason the desktop clients stayed behind.
NetBird replaced its native desktop interface with Wails v3 and React in 2026 and kept a Go daemon
behind it; Tailscale has one Go core under every interface. The console already has a React design
system (DIRECTION-2026-11) and the node agent is already Go.

## Decision

1. **The app is a mesh node, not a profile.** It holds its own key, receives a netmap, talks to
   peers directly and falls back to relays, and obeys the same ACL as any node. Profiles for stock
   apps stay supported as the second choice ("Usa un'altra app").
2. **One core, thin interfaces.** `pkg/clientcore` (Go) owns sign-in, keys, netmap, tunnel,
   connection order (ADR 0037), exit choice (ADR 0032), names (ADR 0034), kill switch state and
   statistics, and reuses the node agent's packages instead of copying them. It exposes one small
   versioned **local API** (state stream plus commands).
   - Desktop (Windows, macOS, Linux): privileged service with the core, unprivileged interface in
     **Wails + React** using the console's tokens, components and strings. The exact Wails version
     is chosen and pinned when phase 1 starts, after reading its release page.
   - Android: the existing Compose interface stays; the profile tunnel is replaced by the core
     through gomobile.
   - iOS: SwiftUI over the same core in a packet tunnel extension, when an Apple developer account
     exists.
3. **Sign-in by device code** (ADR 0035 phase B): the app shows a code and a QR, the person approves
   on the console with their own sign-in and MFA. The app token is bound to the person and the
   installation, scoped, listed and revocable, and stored in the system key store (DPAPI, Keychain,
   Android Keystore, Secret Service or a root-only file on headless Linux). The app never sees a
   password.
4. **Local API security.** Windows: named pipe whose ACL admits only the interactive user who owns
   the installation and administrators. Unix: socket with peer-credential check. No TCP listener.
   The interface can ask the service to do only what the API names; the service validates every
   argument as untrusted input.
5. **Feature parity is tracked per platform and never overstated.** The portal and the app show a
   feature only where it works. Known platform limits: iOS has no per-app split tunnelling without
   device management and cannot act as an exit in the first version; background work on phones is
   bounded by the system; macOS system extensions and store distribution need an Apple account.
6. **Dangerous functions** (NeroNuke, admin) are reached with a fresh console sign-in and MFA inside
   the app, with the same IAM checks; the app token alone never authorises them.
7. **Portal.** When a stable interface build is published for the person's platform, "Aggiungi
   dispositivo" offers **NeroNet first** and WireGuard/AmneziaWG/VLESS as the alternative. Until
   then the portal keeps the stock app first: a test build is never the default.

## Phases

| Phase | Content | Proof required |
|---|---|---|
| 0 | `pkg/clientcore`, local API, device-code sign-in and app tokens in the console | Linux container end to end: sign in, join, reach a peer, revoke cuts it |
| 1 | Windows app: installer, service, tray, connect, devices, exit, names, kill switch, WireGuard → 443 fallback, NeroDrop | Windows CI runner with a real Wintun adapter against a real stack; then one real PC |
| 2 | Linux and macOS with the same interface | Linux desktop container and a macOS CI runner with a real utun |
| 3 | Android on the core: exit picker, fallback, device list; phone as exit | emulator in CI plus one real phone |
| 4 | Native NeroDrop, Cloud PC, admin and NeroNuke in the app | per-feature scenario with MFA |
| 5 | iOS | needs the owner's Apple developer account |

Distribution: MSI/EXE, deb/rpm, pkg, APK, each with a published SHA-256 and a signed update manifest.
Without a code-signing certificate Windows shows a SmartScreen warning and macOS refuses a normal
double click; the download page says so plainly.

## Consequences

- The current `cmd/neronet-{windows,macos,linux}` profile clients become thin wrappers over the core
  and are removed once the core covers them.
- Two new attack surfaces, the app token and the local API, get their own tests before any interface.
- Feature work happens once in the core and once in the desktop interface, instead of four times.

## Phase 0 as built (23 November 2026)

Slice A, console (migration 059): `POST /api/app-auth/device/start|poll`, `token/refresh`, and for a
signed-in person `device/lookup|approve|deny`, `GET /sessions`, `DELETE /sessions/:id`; the app's own
routes live under `/api/app-auth/app/*`. Choices worth knowing:

- An app token (`nna_`, refresh `nnr_`) is an opaque secret, not a console JWT. No console route reads it,
  so reaching admin or NeroNuke with it is impossible by construction; a test walks the whole route
  table and checks it gains nothing over no credential at all. Hashes only are stored.
- The enrolment grant is the existing single-use pre-auth key, now bound to the installation public key
  (`preauth_keys.bound_public_key`), so it enrols exactly one node, owned by the approving person in
  their organisation. Registration itself proves possession of the key.
- Approval needs a fresh TOTP (or recovery) code when the account has a second factor or must have one;
  an account that must have one and has none is refused with `mfa_setup_required`.
- Replaying a replaced refresh token revokes the app and cuts its node. Revoking from the console uses
  the existing key revocation path (revoked key to every peer, credentials dead, ACL epoch bumped).
- The installation proves possession twice. At sign-in start it answers the console's challenge with its
  WireGuard key (purpose `APP_SIGNIN`), so nobody can name a key they do not hold. Every refresh is signed
  with an Ed25519 key kept in the key store (method, path, hash of the refresh token, time, nonce): a stolen
  token without the key is useless and revokes nothing. A lost answer is survivable for 24 hours (the
  previous token, freshly signed, returns a new pair and never leaves two live chains); a token two
  rotations old, or a replaced one after the window, revokes the app and removes its node.
- Revoking an app is one transaction: the session, the grant, the key on the revoked list and the node row
  (kept if an administrator blocked it, left alone if it serves profile devices, never touched unless it is
  this session's own node by owner and full key). The console remembers revoked installation keys beyond
  the 24 hour list, so a registration without a grant is refused the day after too. Removing a node in the
  console ends its app, and an app's person must stay active, in the same role and organisation, with an
  unchanged authentication epoch and no blocked device, at approval, collection, refresh and every request.
- An app is **active**, **suspended** or **revoked**. Suspended is anything that can be put right (a blocked
  device, a changed password, role or second factor, "revoke all sessions", a brief account suspension, an
  expired lifetime, a refresh that came after the day-long retry window): the node is cut off from the
  network and from its peers, its row stays, its key is not banned, and the same installation signs in
  again and is approved again. Revoked is final (a person or an administrator revoked it, a fresh valid
  signature replayed a long-replaced token, an administrator deleted the node): the key is in
  `app_key_bans`, which outlives the purge of old session rows. The app is told which, but only when its
  request was validly signed: `app_suspended` keeps its keys and asks for a new sign-in, `app_revoked`
  forgets everything and replaces them, anything else (a wrong clock) keeps everything and retries with
  the console's time. The standing of the person is enforced on the node routes at every credential use,
  by "revoke all sessions", and by a sweeper, so an app that never refreshes does not keep its node.
- Lock order, for every writer of nodes, app sessions and organisations: the enrolment lifecycle lock first
  (the one registration and the destruction of an organisation take), then organisations and nodes, then
  device codes and sessions, then users and the revoked-key list. Writers that cannot take it first are
  retried on a deadlock.

Slice B, `pkg/clientcore`: device-code client, enrolment through `pkg/control`, connection order walk
(each method once, bounded, forced means first only, a removed device never falls back), state stream,
and the versioned local API (newline-delimited JSON, strict decoding) over a `Transport` interface with
a Linux unix-socket implementation (a private directory per owner inside a verified run directory, peer
credentials checked, and the client checks who is listening before it speaks). Each installation is owned
by one local user and only that user controls it (root only when a service tool asks for it explicitly). The Windows named pipe is
phase 1. Starting the real tunnel from the core (reusing the netmap manager that still lives in
`cmd/sovereign-node`'s `main` package) and the real-stack end-to-end proof are not done yet.

### Proposal: extracting the netmap manager (not started)

The tunnel cannot start from `pkg/clientcore` until the code that applies a netmap and starts the data
plane lives in a package. Today it is `package main` in `cmd/sovereign-node`. Proposal, with no
behaviour change:

- **Files that move** to a new `pkg/meshnode` (history kept with `git mv`): `netmap.go`
  (`netmapManager`, `netmapHolder`, persistence, staleness, revocations), `transports.go`, `exit.go`,
  `meshdns.go`, `awg.go`, `telemetry.go` and the data plane start in `dataplane.go`
  (`startDataplane`, `dataplaneOptions` and its helpers). `drop.go` follows in a second step. Stay in
  `main`: flag parsing, `location.go`, `metrics.go`, identity file loading, `main()` itself.
- **The seam**: a `meshnode.Options` struct and `meshnode.Start(ctx, Options) (Handle, error)`.
  Everything the moved files read from the process today (`os.Getenv` in `exitDNSUpstream`,
  `meshDNSEnabled`, `awgParamsFromEnv`, and the flag values) becomes a field filled by `main`, so a
  library caller never depends on the environment. `Handle` exposes `Up/Down`, the held netmap
  version, and an event callback, which is what `clientcore.Tunnel` wraps. The unexported
  `netmapManager` stays unexported; only `Start`, `Options` and `Handle` are public.
- **Order of work**: (1) mechanical move, package clause and the exports above only, run the full
  suite; (2) move env reads to `main` behind the options; (3) only then write `clientcore`'s
  tunnel on top. Each step is its own commit and must leave the suite green.
- **Tests that pin current behaviour** (all 54 in `cmd/sovereign-node` move with their code and are
  not edited in step 1): `netmap_test.go` and `netmap_failure_test.go` (apply, failed-closed, stale
  fail-closed, persistence), `psk_applied_test.go`, `transports_test.go`, `exit_test.go`,
  `meshdns_test.go`, `awg_test.go`, `awg_e2e_test.go` (tag `awg`), the `profile_*_test.go` set,
  `reregister_test.go`, `identity_test.go`, `telemetry_test.go`, `drop_test.go`; plus the container
  overlay scenarios of `scripts/dev/e2e.sh` (matrix, rule-deny, quarantine, fail-static, revoke)
  as the black-box pin that a real node still behaves the same.

## Slice C: the app on Linux, as a whole-computer tunnel

### Mesh names on the computer (`pkg/clientcore/names.go`)

The service answers mesh names itself at 100.100.100.100, port 53 (UDP and TCP), on the tunnel interface,
and points the system at it through systemd-resolved (per link, the mesh domains only, never the default
route) or through resolvconf when resolvconf owns `/etc/resolv.conf`. With neither it changes nothing
and the app state says `names: not_set_up` and why. What a query gets:

- a name the netmap has: its address; a name under a mesh domain the netmap does not have: NXDOMAIN, and
  it is never asked to any other resolver;
- an unknown single-label name (`nas`, `printer`): REFUSED. It is therefore asked to the network's own
  resolver, exactly as it would be without NeroNet, so the home network's short names keep working. The
  consequence to know about: an unknown short name does leave the machine, towards the network's resolver,
  not towards a public one chosen by the app. A known mesh short name is answered here;
- everything else: REFUSED.

In resolvconf mode the entry is named `lo.neronet` because resolvconf lists local resolvers before the
interfaces of the network; without that the network's resolver was asked first and saw mesh names.

### Kill switch (`pkg/killswitch`, `pkg/clientcore/killswitch.go`)

An nftables table `neronet-app` filters output only. Accepted: loopback, the tunnel interface, packets
carrying the service's packet mark (`0x4e45`), DHCP/DHCPv6, and the private ranges only when the person
allows them. Everything else is refused at once (TCP reset, ICMP admin-prohibited), so a connection that
was open when the switch was armed ends with its next packet instead of hanging.

The service puts the mark on every socket it opens (`pkg/sockmark`: the WireGuard transport through
`fwmark`, the control client, the DERP/WebSocket dialer, STUN and NAT sockets, its own name lookups). The
exemption is therefore the service's traffic, not "root's": another root process is blocked while the
switch is armed (tested).

Modes: `auto` (default; armed while connected through a full-tunnel exit), `on` (while connected),
`lockdown` (also after a disconnect and across restarts; removed only by `off` or by removing the package)
and `off`.

What remains: a process with CAP_NET_ADMIN can set the same mark and so leave; input is not filtered, so a
reply to an inbound connection that arrived on the physical link is dropped on its way out (a server on this
machine is unreachable while armed, by design); LAN discovery broadcasts are not marked and are blocked;
established flows are cut on their next outbound packet, not at the instant of arming.

## Addendum (30 November 2026): the relay fallback, part C

**Status:** Accepted for the Linux app, proven end to end in containers. Part C of this ADR; the direct exit
is part B (ADR 0032 addendum).

When a network blocks UDP the app now carries its WireGuard inside TLS to a relay, goes back to UDP by
itself when UDP works again, and says which it is using. No new transport and no new permission: the "wss"
of the interface is the node's own derp-v2 transport (WireGuard's encrypted packets inside a TLS connection
to a relay the console listed, port 443 in production, 8443 in the lab; the upgrade is the Tailscale DERP
one, not RFC 6455 framing). The `wstunnel` path of `docker-compose.wss.yml` stays what it was: the way a
stock WireGuard app, which has no netmap, reaches a gateway. The relay is available to an app only when the
console's policy allows `derp` for the installation and the organisation, as for any node.

### What is selected where

- **A pin on the peers' paths** (`pkg/meshnode/transportpin.go`, `Params.Transport`, `Handle.SetTransport`).
  `udp` keeps only UDP paths, `derp` only relay paths, empty keeps what the policy allows. The pin only
  removes paths, never adds one, and refuses any other name. Every transport the policy allows stays open, so
  a node pinned to UDP is still connected to its relays and reports them as its homes; changing the pin is a
  change of peer set, with no socket closed and nothing reopened.
- **The order** (`pkg/clientcore/tunnel_transport.go`). The connection order is unchanged: `wireguard` then
  `wireguard-wss`, or the person's or organisation's. A method counts as working only when a peer completes
  a WireGuard handshake over it. UDP is given 8 s (`-udp-wait`); no handshake means blocked and the walk
  moves to the relay. A relay the policy does not offer is reported as such (`failed` in the state) and not
  waited for. If every method ran and nobody answered on any (every other device off), the tunnel comes up on
  the first method and says so (`transport_unverified`), as it did before methods were proved. A forced order
  is never reordered and never falls back.
- **While connected**, a supervisor changes which paths are used and touches nothing else (the interface, the
  routes and the kill switch stay as they are). On the relay it allows every path for a 30 s window and
  returns to UDP if a peer is reached over it; the tries start 15 s after the move (`-udp-retry-initial`) and
  double up to 5 min (`-udp-retry-max`). On UDP, if no peer has handshaken for 3 minutes it tries the relay.
- **What worked on a network is remembered** (`pkg/clientcore/netmemory.go`, `netid.go`). The network is the
  default gateway's hardware address (its address when the neighbour table lacks it) and the Wi-Fi name when
  `iwgetid` gives one, hashed with a salt made on the installation. The file is `transport-memory.json` in
  the state directory, mode 0600, at most 32 networks, and no code path sends it anywhere; the tests check it
  names neither the gateway nor the Wi-Fi. UDP that worked is remembered at once. The relay is remembered
  only after a return to UDP has failed too, because a device that has just joined is unknown to its peers
  for up to one heartbeat, so its first UDP attempt can fail on a network that does not block UDP (the first
  full run of the scenario showed it). The next start tries the remembered method first.
- **Reporting.** The state has `transport` (`udp` or `wss`) and `transport_unverified`; `neronet-appctl
  status` prints them with the method, the exit, the kill switch and why a method was skipped or failed. The
  console is not told: the app's state (exit status included) has never been reported to it. What it already
  gets is the transport of every peer path in the heartbeat (ADR 0042). Reporting the app's own method to the
  console needs a heartbeat field and a column and is not done.

Three supporting changes: the relay connection dials through `pkg/sockmark` (before, the kill switch would
have blocked it); a node sends a heartbeat as soon as its set of relay homes changes, not at the next 15 s
tick (a peer reaches a node through a relay only once the console knows its home and the peer has fetched
the netmap that names it); and the kill switch is replaced in one nft transaction (below).

### What is measured

`scripts/dev/test-app-e2e.sh --wss` runs the whole `--tun` scenario, then `app-wss-e2e.inc.sh`: the real
binaries, console and database, three real mesh nodes, two real derp-v2 relays, the organisation allowing
`udp,derp`, and the app as root with a TUN device. UDP is blocked with nftables inside the app's own
namespace (DNS excepted), never by a flag in the app. Counters in the app's namespace: UDP leaving `eth0`,
TCP leaving `eth0` for the relays, and every packet without the service's mark (`leakwatch`), while a probe
of an ordinary user sends about five times a second through everything below, under kill switch lockdown.
One run, 111 PASS lines for the whole scenario and no FAIL:

| Claim | Measured |
|---|---|
| UDP open: the app uses UDP | state `udp`; 90 000 bytes to a peer and back: 100 232 bytes left as UDP, 104 bytes to the relays |
| The block is real | it dropped packets of the running tunnel at once; (red first) forced to UDP the app does not connect and the peer is unreachable |
| UDP blocked: connects over the relay | connected in 14.2 s (8 s of UDP, then the relay); the state says why UDP was left; real TCP to a peer over the relay; 90 000 bytes: 111 969 bytes to the relays' port, no UDP packet of the service left |
| Memory skips the UDP wait | same restart, 14.6 s without the memory, 6.2 s with it; with it the state has no failed method |
| The memory is private | 0600, 146 bytes, no gateway address, no `ssid`, no `mac:` in it |
| Back to UDP by itself | 10 s after the block was lifted (tries at 5 s, doubling to 20 s in the lab); 90 000 bytes then went as 99 420 bytes of UDP, 0 to the relays; the next start goes straight to UDP (1.0 s) |
| Nothing leaks while the path changes | leak4 4 to 4, dnsleak 8 to 8, leak6 0 to 0 over about 1 100 probe attempts through the forced failure, the walk, two restarts and the return; (red first) the same probe with no kill switch is counted (0 to 4) |

The scenario found a real leak: with the previous kill switch code one probe packet left at a restart under
lockdown (the watch's destination set held the probe's address). `Switch.Arm` deleted the old table with one
`nft` command and loaded the new one with another. It is now one transaction (`add table`, `delete table`,
then the ruleset, applied all or nothing); the test was changed first and failed against the old code.

Also in this change: the exit flow table of ADR 0032 is capped at 65 536 flows (a full table drops new
flows, never evicts a live one).

### What is not covered

- **A UDP path that goes quiet while connected** (moving from home to a hotel without reconnecting) has unit
  tests with a fake node but no container scenario; its trigger is three minutes without a handshake, and the
  scenario does not wait that long. Nothing in the scenario blocks UDP in the middle of a session.
- **A new device's first connect** may use the relay on a network that does not block UDP: its peers learn of
  it within one heartbeat (15 s), longer than the 8 s UDP wait. It then returns to UDP within one retry.
- **Only the Linux app**, in containers: no real network that drops UDP, no real 443 (the lab relay listens on
  8443), no Wi-Fi name (the container has none, so the network is named by the gateway alone),
  macOS, Android or iOS.
- **A network that blocks the relay too** (TLS inspection, 443 closed) is not tried; the order has no third
  method wired (AmneziaWG and VLESS are not in the app).
- **The console is not told** the app's method (see Reporting).
- The relay carries traffic only to peers that announce a home on it; a peer with no relay home is
  unreachable while UDP is blocked.

## Addendum (30 November 2026): the Windows app, first slice

**Status:** Started. A Windows service, a named-pipe API, a Wintun tunnel for the mesh prefix, mesh names
through the Name Resolution Policy Table, sign-in against a console with a peer, and a kill switch on Windows
Filtering Platform filters, each run on a real Windows runner (second slice, below), and an MSI (third slice). Not a finished app: no
exit and no signing certificate yet.

### What is built

- **Local API on a named pipe** (`pkg/clientcore/transport_windows.go`, `pipe_sddl.go`). `\\.\pipe\neronet-app`,
  the same newline-delimited JSON as the unix socket, never TCP and refused for remote clients. Three layers, as
  on Linux: the first instance of the pipe is created with `FILE_CREATE` (a pipe that already exists stops the
  service instead of being served); its DACL is protected and names SYSTEM and the installing user's SID only
  (`D:P(A;;GA;;;SY)(A;;GRGW;;;<sid>)`, the user cannot rewrite it), so another user, an administrator included,
  is refused at the open; and after the connection the process on the other end is looked up
  (`GetNamedPipeClientProcessId`) and its token's user must be the owner or SYSTEM. The client opens at the
  anonymous impersonation level, so the service cannot impersonate it and the second check is by process, which
  a recycled process id could in principle fool; that is why it is the second layer. The client (`DialPipe`)
  checks that the pipe is served by SYSTEM before it says anything, so a pipe an impostor made first is not
  handed a sign-in code.
- **`neronet-appd` as a service** (`cmd/neronet-appd`, `golang.org/x/sys/windows/svc`). `install`, `uninstall`,
  `start`, `stop`, `run` (foreground). `install` records the installing user as the owner (`-owner-sid`
  overrides), refuses to install a program that is not under Program Files (the service is SYSTEM; a
  directory others can write is a way to SYSTEM), and refuses `-dataplane tun` without `wintun.dll` beside the
  program. State (keys, stored netmap, `service.log`) is in `%ProgramData%\NeroNet\app`, protected to SYSTEM and
  Administrators; keys are in the DPAPI store the Windows profile client already used. The service stops itself if
  its API ends, rather than run unreachable.
- **Tunnel** (`pkg/dataplane/tundev_windows.go`). A Wintun adapter named `nero0` through wireguard-go's `tun`
  package; the address with the overlay prefix length, the IPv4 MTU, and one on-link route for the mesh prefix
  (added only if the IP stack has not made it). No default route, no other route. `wintun.dll` is Wintun 0.14.1
  from wintun.net, downloaded in CI and checked against the SHA-256 `07c25618...ef51` (the digest wintun.net
  publishes) before it is extracted; it is never committed.
- **Mesh names** (`pkg/clientcore/names_nrpt.go`). The service answers mesh names on 100.100.100.100 (added to the
  adapter without becoming a source address) and one NRPT rule, `.mesh` and `.neronet` (the netmap's domains)
  to that address, marked by a comment that names it. Only rules with that comment are ever removed: at
  Stop, and at the next start of the service if it was killed. The domains come from the console and go into a
  PowerShell command, so only plain labels are let through. Every other name keeps the network's resolvers.
- **`neronet-appctl`** dials the pipe (`-socket` takes the pipe name, default the app's; `-service-sid` instead of
  `-service-uid`).

### What is measured

Workflow `windows-app.yml` on `windows-latest` (a disposable runner, elevated), run 46443100306 on the code of the
branch, all steps green:

| Claim | Measured |
|---|---|
| Windows code builds, unit tests pass | `go build`, `go vet`, `go test ./pkg/clientcore ./cmd/...` (the pipe tests also run unprivileged on a developer's Windows 11) |
| `wintun.dll` is the pinned one | SHA-256 of the zip checked before extraction |
| A real Wintun adapter carries the mesh prefix | adapter `nerotest0` up with 100.64.7.2/10, IPv4 MTU 1420; a TCP connect to 100.64.7.9 comes out of the adapter as a packet read from the device; the adapter is gone after Close |
| Mesh names resolve through the system resolver | a real lookup of `server.mesh` through Go's resolver (the system one on Windows) returned the address in the netmap, through the NRPT rule and the service on 100.100.100.100 (10.6 s for the whole test, with retries for the address check); after Stop the rule is gone and the name does not resolve |
| The service installs, runs and stops | installed from Program Files and started by the SCM; an install from another directory is refused |
| The owner reaches it over the pipe | `appctl status` says signed out; `killswitch lockdown` is refused with a reason |
| A second local user is refused | a standard local user created in the runner runs `appctl status` and gets `open \\.\pipe\neronet-app: Access is denied` |
| The state directory is closed | its ACL admits SYSTEM and Administrators only |
| A sign-in with no console fails visibly | an error with the reason, and the service keeps answering |
| Stop leaves nothing | pipe gone, no NRPT rule of ours, service removed |

The CI job went red three times on real mistakes before it went green: the first run of the adapter test found
the route call failing ("Element not found") and the MTU not being set, and a test that read the MTU through
`net.Interface` saw the larger of the IPv4 and IPv6 values.

### Second slice (30 November 2026): sign-in, a peer, and the kill switch

Workflow `windows-app.yml`, run 46461927666 (all steps green, 0 failures; head 6ff270b) on `windows-latest`,
elevated. `scripts/ci/windows-app-e2e.ps1` runs the console natively on the runner: a PostgreSQL 17 cluster
made with `initdb`, the Node backend with no Valkey (its log says it runs on the in-memory state bus), a
`sovereign-node` as the peer (netstack, its own WireGuard port, overlay echo on 9999), and the app's service.

| Claim | Measured |
|---|---|
| Sign-in by code | `neronet-appctl signin` shows a code; the console API approves it for a person with an authenticator (the same driver as the Linux scenario); the service enrols and reports `disconnected` |
| Tunnel, by address | method `wireguard`, transport `udp`; adapter `nero0` up with the overlay address; a real TCP echo to the peer's overlay address (100.64.0.1:9999) through the tunnel |
| Tunnel, by name | the app reports names `nrpt`; the peer's `.mesh` name resolves with the system resolver to its address and a TCP echo by name works; an unknown mesh name does not resolve |
| Teardown | after `disconnect` no adapter and no NRPT rule; after stop no pipe; after uninstall no service and no filter of ours |
| Kill switch off | status `off/auto`; the platform holds no filter of ours; an ordinary process (the test's own PowerShell, not the service) sends five UDP datagrams and a TCP connect to 203.0.113.80 (TEST-NET-3), and `pktmon` on the network card counts 16 packets to that address |
| Lockdown, tunnel up | status `armed`; 10 filters of ours, one naming `neronet-appd.exe` by application id; the same probe: TCP connect refused (WSAEACCES), 0 of 16 packets reach the card; the peer is still reached through the tunnel, by address and by name |
| Lockdown, tunnel down | after `disconnect` status `blocking`, adapter gone, same probe: 0 packets; the service still answers on its pipe |
| Lockdown across a restart | with the service stopped the filters are still in the platform and the probe still puts 0 packets on the card; after start the stored mode is back (`blocking`), and the service brings the tunnel up again under lockdown and reaches the peer; the ordinary probe is still refused |
| Removal restores everything | `killswitch off`: no filter of ours left, the probe again puts 16 packets on the card, the tunnel and the peer are untouched |

How it is built (`pkg/killswitch/wfp_windows.go`, on a direct binding of `fwpuclnt.dll` in `wfp_native_windows.go`; see "Memory safety of the filter calls" below):
persistent filters in one sublayer at the outbound connect layers (ALE_AUTH_CONNECT, IPv4 and IPv6).
Permitted: the service's own program (the application id of the installed `neronet-appd.exe`), loopback, the
`nero0` interface (looked up by name at each change, since the adapter's identity changes when it is created
again), DHCP and, when the person allows it, the local network. A hard block catches the rest. The modes are
those of Linux (auto, on, lockdown, off, the same controller). The filters are persistent for every mode, so a
killed service leaves the way out closed, as the nft table does on Linux; a start applies the stored mode
(anything but lockdown removes them) and `neronet-appd uninstall` removes them. A change adds the new
generation of filters before it removes the old, so no instant is without a block.

Failures on the way, all real: the first run hung in `pg_ctl start` (the server inherited the script's pipe);
the second had the app and the peer told the same WireGuard port by the console (`sovereign-node` has a
`-wg-listen-port` now); the first armed runs counted 1 packet that was `pktmon`'s own listing of its filter,
not traffic. One run lost the service right after a restart under lockdown with nothing in the log (a panic
goes to the standard error, which a service does not have; it is now written to `service.log`); the next two
runs did not reproduce it, and the run after them did, with the trace: `github.com/tailscale/wf` fills memory
outside the Go heap with structures that hold pointers and relies on `//go:notinheap` (honoured by Tailscale's
own Go toolchain, not by the standard one) to skip the write barrier, so a collection that was marking at that
moment ended the process with `bulkBarrierPreWrite: unaligned arguments`. The kill switch now finishes a
collection and forbids the next one while it calls the library (`quietGC`); the end-to-end run switches the
mode 20 times to look for a service that dies now and then. That was a workaround for a dependency, not a
fix of it; the next section replaces it.

#### Memory safety of the filter calls (December 2026)

`github.com/tailscale/wf` and `quietGC` are gone. `pkg/killswitch/wfp_native_windows.go` binds the dozen
`fwpuclnt.dll` calls the kill switch needs (engine open and close, transaction begin, commit and abort,
provider, sublayer and filter add, filter, sublayer and provider delete by key, application id from file name
and free memory) through `golang.org/x/sys/windows`. The rule, written at the top of that file: everything the
platform reads is either a structure in `LocalAlloc` memory whose Go type holds no Go pointer (a `uintptr`
stands for every pointer, so no store into it needs a write barrier and the collector has nothing to scan),
or a small Go variable passed by address inside the argument list of `LazyProc.Call` (marked
`//go:uintptrescapes`, so it is kept alive and not moved for the call). The memory is freed after the call, and
nothing WFP returns is kept (the application id blob is copied into a string and released with
`FwpmFreeMemory0`).

What did not change: the provider, sublayer and filter keys (so filters left by an older build are replaced and
removed by this one; there is nothing to migrate), weights, conditions (service application id, tunnel
interface by name, loopback flag, DHCP, local network when allowed, endpoints), the hard block last, the
persistent flag, and the add-then-remove generation swap. What did: one generation is added inside one
transaction (all or none, where the earlier code rolled back by hand), and the FWPM_FILTER0 layout now follows
the header (the library's copy had the context union as two fields). The code is 64-bit only: a 32-bit Windows
build stops at compile time, because the layouts would be wrong.

Proof, all on GitHub Actions `windows-latest` (nothing ran on a developer's computer):

- Unit tests (`pkg/killswitch`): sizes, alignment and field offsets of each structure against the values of
  the 64-bit headers written out by hand (FWPM_FILTER0 is 200 bytes, FWPM_FILTER_CONDITION0 40, FWPM_PROVIDER0
  64, FWPM_SUBLAYER0 72, FWPM_SESSION0 72, FWP_V4/V6_ADDR_AND_MASK 8 and 17); a reflection check that no
  native type holds a pointer, slice, string or interface; marshalled values read back from the arena (an
  application id blob with its terminator, a 64-bit interface id, flags, ports, IPv4 and IPv6 prefixes and
  addresses, hard block flags); 3000 marshalling rounds with a collection every 100. The package is also run
  with `GOGC=1 GODEBUG=invalidptr=1,cgocheck=1` three times. arm64: the package builds, vets and its tests
  compile (`scripts/dev/test-go.sh`); they were not run on an arm64 machine.
- The whole windows-app workflow (sign-in, tunnel, names, the kill switch probes with `pktmon` counts) as before.
- A stress step in the end-to-end script: the service is restarted with `GOGC=1` and
  `GODEBUG=invalidptr=1,cgocheck=1` (set in the service's registry `Environment`; the service logs the values
  it started with, and the step checks that line), then switched 300 times between lockdown and off. It must be
  the same process at the end and answer, no filter of ours may be left after the last off, the probe must be
  refused in lockdown with no packet on the card, pass with the switch off (packets on the card), and
  `service.log` must hold no fatal error or panic.

Measured, ten runs of the workflow on this change (GitHub run ids, green: 46474894158, 46474925591,
46474938778, 46478979946, 46478985347, 46478990648, 46478995832; red: 46474932013, 46477006733, 46479001582):
the 300-cycle stress step ran in all ten and passed in all ten, 3000 cycles (6000 mode changes, each an Arm or
a Disarm through the service) with no crash. The cycles took 85 to 161 s per run (85, 87, 140, 115, 161, 137,
143, 99, 89, 95); the service was the same process at the end of every run; handles went from 182-184 to
204-206 and working set from 18 to 20 MB, the same in every run (a plateau, not growth per cycle); no fatal
error or panic in `service.log`; in lockdown the probe was refused with 0 packets on the card, and with the
switch off the card saw packets again. The code before this change ended in the runtime crash once in four
runs. Ten runs without a crash is evidence, not proof (a crash that happened once in four would be missed in
ten runs with probability about 6 %), so the construction (no Go pointer in memory the platform reads) and the
unit tests carry the argument, and the runs only back it.

Three of the ten runs were red, all in the same place, which is not the kill switch: after the service is
stopped and started under lockdown and reconnected, the WireGuard handshake with the peer does not complete
in the minute the script waits (the service log shows the peer's initiations rejected as replays and the
service's own going unanswered), and the peer is still unreachable after the kill switch is turned off. Every
kill switch check of those runs, the stress included, passed. A control run of `main` (the code before this
change, run 46479006363, started by hand) failed at the same checks and nothing else, so this is an existing
peer or tunnel start-up flake that this change neither caused nor fixed. It is not investigated here and
means the workflow is not reliably green: seven of ten on this change, none of one on `main` today.

`cgocheck=1` does nothing here (no cgo); it is set because it was asked for and costs nothing.

#### The flake that was not the kill switch: a peer that went deaf (30 November 2026)

The red runs described above ("after restart: the peer is not reachable", still unreachable after the switch
is off) had one cause, in product code, found from the peer node's own log (the e2e now prints it, and the
console's endpoints, the app state and a `pktmon` capture of the two WireGuard ports, when the peer does not
answer).

- Evidence. In every red run that carried the new diagnostics (46486546596, 46486521899, 46486510912) the peer
  node's log has, within seconds of the service being stopped, `[dataplane] Failed to receive wrapReceive
  packet: An existing connection was forcibly closed by the remote host.` and nothing received after it: the
  peer kept sending handshake initiations (the app answered each, "Sending handshake response"), and
  nothing the app sent came back to it. Earlier red runs (46479006363, 46481657493) show the same picture from
  the app's side. The peer sends initiations and keepalives to the app's UDP port only in the first minutes
  after a connection (while its handshake is still being retried), and the service is stopped for a second or
  two: a send that lands in that gap finds the port closed. That race is the 3 in 10.
- Cause. A UDP send to a port nobody listens on draws an ICMP port unreachable, and Windows reports it as an
  error (WSAECONNRESET) on the next read of the sending socket. wireguard-go ends a receive loop on an error it
  does not know, so the peer's IPv4 socket was never read again; the node stayed deaf to the app until it
  was restarted, which is why switching the kill switch off changed nothing. A node that restarts is the
  normal case for a mesh, and the same would have hit the app when its peer restarted.
- Fix (`pkg/transport/mux.go`, `peergone_*.go`). The mux's receive wrapper turns that error into an empty read,
  so the loop goes on. Other errors, and a closed socket, pass through unchanged. The unit test
  (`peergone_test.go`) fails without the change (the error reaches the loop) and passes with it.
- A second, smaller finding of the same investigation: the mux drops, unread, a packet from an address no
  peer declares, as designed, and said nothing. It now notes each such source once in 30 s with the declared
  addresses (`[transport] dropped a packet from ...`). The peer log of the red runs shows it too, for the first
  seconds of a connection, before the peer's netmap carries the app's endpoints; that is the 10 to 25 s the
  first handshake takes and is not a fault.
- Not the cause, and a harness fault of its own: one run failed `tunnel down: 1 packets left` (46480719699,
  46486473580). The captured packet was inbound (`203.0.113.80.80 > runner`, a reset answering a SYN sent while
  the switch was off). The capture now counts only packets whose destination is the probe address; the phase
  with the switch off still has to capture the probe's own 14 to 16 packets, so a count that missed outbound
  packets would fail there.

Measured on `windows-latest`, same workflow. Before the fix: of the seven runs started on the diagnostics
build, three failed at "after restart" (46486546596, 46486521899, 46486510912), one at the inbound packet
(46486473580), three passed (46486534217, 46486498898, 46486487196); plus the earlier reds 46479006363,
46481657493. After the fix (head 8acc4de): eleven of eleven green, run ids 46489067792, 46489069816,
46489079598, 46489090949, 46489103322, 46489114197, 46489125987, 46489138427, 46489150012, 46489161783,
46489172935. A loop of eight service restarts under lockdown (the `restart_loops` input) passed 8 of 8 even
before the fix (46481676697, 46481710664): the peer only sends in the first minutes of a connection, so the
loop is a regression check for the restart path, not the reproduction. Eleven green runs against a failure
rate of 3 in 10 would be missed with probability 0.7^11, about 2 %.

### Third slice (December 2026): an installer

An MSI for the app (`packaging/windows/neronet-app.wxs`, built by `scripts/windows/build-msi.ps1` with WiX
Toolset 5.0.2). Nothing is committed but the source, the build script and the installer script of the toolset;
`install-wix.ps1` downloads the official `wix-cli-x64.msi` of the v5.0.2 release and checks it against the
pinned SHA-256 `097383b2...e8d0` (the digest the release's own metadata file states, and the one measured on
the downloaded file) before running it. `wintun.dll` is the pinned Wintun zip as before.

**What it does.** Per machine, x64: `neronet-appd.exe`, `neronet-appctl.exe` and `wintun.dll` into
`C:\Program Files\NeroNet`; the folder is appended to the machine PATH (a per-machine install has no one user's
profile to put it in; the pipe still admits only the owner, so the PATH entry gives nobody access); the service is
registered and started; registry values `ControlUrl`, `OwnerSid`, `DeviceName` and `Version` under
`HKLM\SOFTWARE\NeroNet` carry what an upgrade needs.

**The service is made by the program, not by WiX.** The MSI runs `neronet-appd install` and `start` as deferred,
non-impersonated custom actions (SYSTEM), with `-control-url` from the property `CONTROLURL`, `-owner-sid` from
`OWNERSID` (default: the installing user, the Windows Installer property `UserSID`; an upgrade keeps the owner it
had) and `-name` from `DEVICENAME`. Reason: `install` is where the command line, the start type, the Program
Files rule, the check for `wintun.dll` and the owner's validity live; a `ServiceInstall` element would be a second
description of the same service that has to be kept equal by hand, and it cannot compute the owner. The cost is a
custom action (and a rollback one, `uninstall -keep-filters`). The state directory's ACL is made by the service
itself at its first start (`ensureProtectedDir`), so it is the same however the service was installed. The smoke
script checks the claim instead of assuming it: it makes the service by hand with `install` and by MSI and
compares display name, description, start mode, account, error control, type, failure actions, security
descriptor and command line (ten fields; all equal), and reads the state directory's ACL
(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`).

**Uninstall** runs `neronet-appd uninstall` (new flags): it stops and deletes the service (also when the service is
already gone), removes the mesh-name rule (new: by comment, so a service that was killed leaves none), removes
the kill switch filters, and with `-purge-state` deletes the state directory (found from the service's own
command line, refused unless it is an absolute path three levels down). **Decision on state:** an uninstall
deletes the keys, the sign-in and the log, because the private key of a device that was uninstalled should not
stay in a folder nobody owns, and a reinstall is a new sign-in; `msiexec /x ... KEEPSTATE=1` keeps the directory
and the next install picks the sign-in up again (measured below). The filters are always removed on uninstall:
leaving the computer shut off with no program is the one outcome the filters must never have.

**Upgrade** (a higher `ProductVersion`, same UpgradeCode, `MajorUpgrade`): the old version is removed first with
`uninstall -keep-filters` (so lockdown is never lifted between the two versions: the filters name the program by
its path, which the new version keeps) and without purging the state; the new one registers the service with the
console address, name and owner it read from the registry before the old version went, so the upgrade needs no
property. **The tunnel comes back** because the core now remembers that it was wanted up
(`pkg/clientcore/resume.go`: one value in the key store, set by a successful connect, cleared by the person's own
disconnect, by a sign-out and by a revoked device; a stop of the service is not a disconnect). A service started
with `-resume` (the default on Windows; Linux never calls it) reconnects at start and retries, a second apart
doubling to two minutes, until it is up. This is also what a reboot needs; the end-to-end steps that restart the
service now wait for it.

**Signing.** The default build is unsigned. `build-msi.ps1 -Sign`, used only by the `signed-release` job
(manual dispatch, `main` only, environment `windows-release`, as the Android job), takes a PFX
(`WINDOWS_PFX_BASE64`, `WINDOWS_PFX_PASSWORD` secrets), signs with `signtool` (SHA-256, RFC 3161 timestamp,
default `http://timestamp.digicert.com`, `WINDOWS_TIMESTAMP_URL` overrides), deletes the PFX, then runs
`signtool verify /pa /tw`, requires `Get-AuthenticodeSignature` to say Valid with a timestamp and the signer's
thumbprint to equal the variable `WINDOWS_CERT_SHA1`. With no certificate it fails with a message and never falls
back to an unsigned file. **This path has not been run**: there is no certificate and none was made; the job and
the script were read and parsed, not executed.

Measured on `windows-latest` (elevated runner, nothing on a developer's computer), workflow `windows-app.yml`,
first full run 46505446342 (all steps green):

| Claim | Measured |
|---|---|
| MSI builds, unsigned | `wix build -arch x64`, one MSI plus a newer one built from stripped binaries; SHA256SUMS in `sha256sum` format; the first uploaded as an artifact |
| Install | `msiexec /i /qn /l*v`: three files in Program Files, service running, pipe served, `neronet-appctl` (run by the installing user) answers signed out, found on the PATH of a new process, registry values present, owner SID in the service's command line |
| Same service as `install` | ten fields equal, including the service security descriptor; state directory ACL as above |
| Uninstall | service, files, pipe, `ProgramData\NeroNet`, PATH entry, registry key, NRPT rule, adapter, WFP filters and the Programs entry all absent |
| KEEPSTATE=1 | state directory and its content kept, everything else gone |
| Failed install | a service already named `NeroNetApp` makes `install` fail: msiexec 1603 and no file left in Program Files |
| The whole end-to-end script on the installed copy | sign-in, tunnel, address and name, kill switch probes with `pktmon`, the 300-cycle stress: every check as before |
| Upgrade 0.1.0 to 0.1.1 under lockdown with the tunnel up | version, `neronet-appd.exe` SHA-256 and process id changed; one Programs entry; same command line without any property; same node id and account; mode still lockdown, filters in the platform (never removed); the tunnel was up again with no `connect` asked for and the peer answered; an ordinary process was still refused |
| Uninstall with KEEPSTATE=1 from lockdown, install again, uninstall | after the first uninstall no filter and the probe leaves the machine, the keys stay; after the install the sign-in is the same node and lockdown is back from the stored mode (filters in the platform); the final uninstall leaves nothing (list above) and the probe leaves |

Run ids of the workflow on this change, all green: 46505446342 (head 42978a3), and on head e4157f5 46506956314 (push), 46506969908 and 46506975495 (manual dispatch; the red runs before the first green were 46504640253 and 46504988430, the two bugs below).

Found on the way, in CI: a duplicate `SetProperty` id (WiX error 92), and a PowerShell step that took the exit
code of its last native command (a clean script ended red); both fixed.

**Not covered by this slice.** No interactive installer (no UI: an interactive double-click without `CONTROLURL`
stops with a message; the address is a property, not a dialog). Signing not run (above). arm64 not built. Not run
on a client edition of Windows or a real PC. A repair (`msiexec /f`) was not run. An upgrade over a version made
before this one is not supported (no registry values, `uninstall` without `-keep-filters`): the first MSI is the
baseline. The tunnel resumes whenever the service starts, whatever the person's session is doing. `UserSID` is
the account that runs the installer: a standard user who elevates with an administrator's credentials gets the
administrator as owner (pass `OWNERSID`); a deployment tool running as SYSTEM gets SYSTEM, which no person can
drive (pass `OWNERSID`).

### What is not done

- **Kill switch and names.** The service's own name lookups go through the DNS Client service, not its own
  socket, and that service's queries are blocked while the switch is armed (which is also what stops other
  programs' lookups from leaking). The tests use a console at a numeric loopback address. A console, relay or
  peer given by a host name cannot be resolved by the service under lockdown with the tunnel down; the fix
  (the service resolving by itself, or exempting the addresses it resolved) is not done. Mesh names resolve
  under lockdown, through the tunnel.
- **The service's exemption is shown by the filter dump and by reconnecting, not by a remote packet.** The
  console and the peer in the test are local addresses, so a reconnect would also pass on a loopback rule.
  The block was proved against one ordinary elevated process (TCP refused, nothing on the card), not a second
  user, an IPv6 destination or ICMP. Another process started from the same program path is exempt.
- **Auto mode never arms**: it arms with a full-tunnel exit, and Windows has no exit yet.
- **A computer left in lockdown without the service** (removed by other means, or a service that cannot
  start) stays shut off until the filters are removed: `neronet-appd uninstall` does it, and so does turning
  the mode off.
- Measured on one virtual machine with one network card, not on a real PC.
- **No exit** (full-tunnel routes and the resolver for an exit), refused with a reason. **Relay fallback not
  tested on Windows**: the code is the shared code and the 8 s UDP wait applies, but no Windows run has blocked
  UDP. No remembered network (no gateway identification).
- **Signing.** The MSI (third slice) is unsigned: no certificate yet, and the signing job has not run. `neronet-appd install` still works by hand.
  `wintun.dll` is loaded by the library from the program's directory with no Authenticode check of our own.
- **No Windows Firewall rule**: an inbound connection from a mesh peer to a program on this computer is subject
  to the profile of the Wintun network (public by default) and is not opened by the app.
- The peer check by process id (above) and the owner being the installing user, not "the interactive user" of
  whoever is logged on: a second user of a shared PC has no app until they install their own.
- Not run on a real PC (only a developer's unprivileged pipe tests) and not on a Windows client edition or ARM: the runner is a virtual Windows Server. The filter calls are proved memory-safe by construction (no Go pointer in memory the platform reads) and by the runs above, not by a formal argument about the platform's own memory; a crash that never showed in the runs listed cannot be excluded.

## Addendum (December 2026): the macOS app, first slice

Status: built and measured on a disposable runner; not shipped as an installer.

The service of the Linux and Windows apps on a Mac: `neronet-appd` as a launchd daemon over `pkg/clientcore` and
`pkg/meshnode`, driven by `neronet-appctl`. No Mac was used by the developer: everything below was run on the
GitHub Actions `macos-latest` runner (`macos-26-arm64`, macOS 26.7.2, a virtual machine with passwordless sudo,
pf disabled when the job starts), workflow `macos-app.yml`. The runner is thrown away after each run.

### What is built

| Part | How |
|---|---|
| Local API | The Linux unix-socket transport (`transport_unix.go`) now builds for macOS: a directory per owner inside a verified run directory, and the peer's credentials read with `LOCAL_PEERCRED` and `LOCAL_PEERPID` (`peer_darwin.go`; `LOCAL_PEERCRED` is what `getpeereid(3)` returns). The run directory is `/Library/Application Support/NeroNet/run`, not `/var/run`: `/var/run` is writable by its group (`root:daemon`, mode 775) and the transport refuses a run directory below one that others can write. |
| Daemon | `neronet-appd install` (as root, through `sudo`; the invoking user becomes the owner) creates the group `_neronetapp`, copies itself to `/usr/local/libexec/neronet-app/` (root-owned, checked), writes `/Library/LaunchDaemons/com.neronet.app.plist` (run as root with that group, `RunAtLoad`, restart only after a crash) and bootstraps it. `uninstall [-purge-state]` boots it out and removes the plist, the program, the group, the resolver files, the pf anchor and token, the socket directory and the log. |
| Tunnel | `pkg/dataplane/tundev_darwin.go`: wireguard-go's `tun.CreateTUN` on a fixed `utun233` (the service must know the name before the device exists; a unit that is taken is an error), the overlay address as `ifconfig ... alias`, one `route add -net` for the mesh prefix, no default route. |
| Names | One marked file per mesh domain in `/etc/resolver` (`nameserver 100.100.100.100`); only a file with our marker is ever overwritten or removed, and a foreign file of the same name stops the names with a reason. The service answers on `100.100.100.100:53`, an alias of **lo0** (see below). Removed at stop and at the next start. |
| Kill switch | pf (`pkg/killswitch/pf.go`), modes auto, on, lockdown, off as on Linux. |
| Keystore | `NewDefaultKeyStore` no longer picks `EnclaveKeyStore` on macOS: that type was an encrypted file store under a name that claimed the Secure Enclave, and it did not even compile (an unused import: `GOOS=darwin go build ./pkg/...` failed on `main`). The device now reports the file store it uses. |

### The kill switch on pf, and why it is built this way

- **Where the rules live.** An anchor `com.apple/100.neronet-app`, reached by the stock `anchor "com.apple/*"` of `/etc/pf.conf`; the main ruleset is not touched. `Arm` reads the main ruleset and refuses, with the reason, when it has no such line (a customised `pf.conf`), so the switch never reports itself on while doing nothing.
- **Switching pf on and putting it back.** `pfctl -E` gives a token, kept in the state directory; `pfctl -X token` gives it back, so pf is disabled again only if nothing else holds it. A service that was killed releases the old token at its next start.
- **How the service's traffic is told from everybody else's.** pf has no packet mark. A pf rule can match the user or the group that owns a TCP or UDP socket. The user would be root, which also runs every other privileged process, so the rule matches the **group** `_neronetapp`. launchd's `GroupName` sets only the effective gid (measured: `uid=0(root) gid=0(wheel) egid=378`), so the daemon calls `setgid` itself before it opens a socket. A group was chosen over `route-to` the utun because the service must reach the console and the peers outside the tunnel, and only the socket's owner tells those from everybody else's.
- **Measured on the runner, before the code existed** (probe, 5 UDP packets to a test-net address, counted on `en0` with tcpdump): pf off, root: 5 packets; pf armed, root with gid 0: 0; armed, root after `setgid(G)`: 5; armed, the runner's user: 0.
- **The rules are stateless (`no state`).** The first version used the default `keep state`, which for TCP matches only the SYN: a connection older than the switch fell through to the block and was reset. On the runner the console's loopback database connections timed out and the daemon could not reconnect after a restart. With `no state` a restart under lockdown reconnects (input is not filtered, so replies need no state).

### What is measured

Workflow `macos-app.yml` on `macos-latest` (arm64), the script `scripts/ci/macos-app-e2e.sh` in four steps (the runner cannot report its log to GitHub while the switch is armed, so the part before it is a step of its own).

| Claim | Measured |
|---|---|
| Build, vet, unit tests | arm64 native and amd64 cross-built; the tests of `clientcore`, `killswitch`, `dataplane`, `keystore`, `neronet-appd`, `neronet-appctl` run on the Mac |
| utun and mesh route | as root, `TestUtunCarriesTheMeshPrefix`: the device exists with the address and MTU, a mesh address routes into it, 192.0.2.77 and 8.8.8.8 do not, a connect to a mesh address puts its SYN on the device, the device is gone after `Close` |
| Install | the program and the plist belong to root (0755 and 0644), the daemon runs as root with the real gid of `_neronetapp` and answers `signed_out` on its socket; the socket directory is the person's, mode 0700 |
| Another local user | a user created with `dscl` (uid 1099) cannot connect (permission denied at the directory); with the directory and socket deliberately opened to everyone, the Go tests run as root (a client as another uid) show `LOCAL_PEERCRED` alone refusing it before a command is read, and root refused unless admitted |
| Sign-in and tunnel | device-code sign-in approved through the console API as in the Windows script; `connect`: method `wireguard` over UDP, `utun233` with the mesh address |
| Peer by address and by name | real TCP with the `E` echo of the measurement protocol to the peer's overlay `:9999` by address, and by `<name>.mesh` through `/etc/resolver/mesh` and the system resolver (`getaddrinfo`); an unknown `.mesh` name does not resolve |
| Console on the runner | Node backend and PostgreSQL 16 (Homebrew), the backend log says it runs on its in-memory state bus (no Valkey) |
| Kill switch, red first | with it off, a probe from an ordinary process (UDP and a TCP connect to 198.51.100.7) puts 8 packets on `en0` (source the runner's address, destination the probe's); armed in lockdown: 0, the app reports `armed/lockdown`, pf `Enabled`, the anchor holds the rules; the peer is still reached by address and by name and the tunnel stays connected |
| Restart under lockdown | `launchctl kickstart -k`: the rules are in the kernel right after the kill, 0 probe packets with the daemon down or coming up, the tunnel resumes by itself, the peer answers, mode `lockdown` read from the state file |
| Off restores pf | after `killswitch off`: the anchor is empty, pf `Disabled` as before the run, the token file gone, the probe leaves again (8 packets) |
| Nothing left | disconnect removes the resolver files and `utun233` while the daemon runs; `uninstall -purge-state` from a connected daemon leaves no plist, job, utun, lo0 alias, resolver file, pf anchor, token, socket, program, group or log, and pf is `Disabled` |

Found on the way, in CI: `/var/run` is group-writable (above); `keystore` did not build for macOS; the resolver address
on the point-to-point utun had a host route **into the utun**, so a query to it never reached the service (`dig`
timed out; `netstat` showed `100.100.100.100 ... UH utun233`), fixed by making it an alias of `lo0`; the first
end-to-end script sat for 35 minutes in one step because the runner loses its connection to GitHub while pf is
armed, which is why the script now has phases and a guard that empties our anchor after five minutes.

Run ids of `macos-app.yml` on this change, green (every step, every check): 46539512652 (head d59e0ad) and 46540363956 (head 25cf68a), and the run of the commit that added these ids. The red runs before them found the bugs above: 46523114731 (unit tests), 46524016854 and 46530298059 (the single end-to-end step lost to the armed switch), 46533357011 and 46536724375 (stateful rules, then names).

### What is not done

- **No installer and no notarization.** A `.pkg` that Gatekeeper accepts needs a Developer ID Installer certificate,
  and notarization needs a Developer ID Application certificate and an Apple Developer Program membership. The project
  has neither, so nothing here is signed: the program is installed by `neronet-appd install`, which copies the binary
  that is run. Not run: a signed build, `notarytool`, a `.pkg`, an upgrade over an installed copy.
- **No exit.** A full-tunnel exit (routes, the resolver pointed at the exit, the kill switch armed for it) is refused with
  "not available on macOS yet". The mode `auto` arms only with an exit, so on macOS it never arms.
- **The switch is not there before the daemon.** pf rules are in the kernel, not on disk: after a reboot the machine is open
  until launchd has started the daemon and the daemon has re-applied lockdown. A restart of the daemon was measured, a
  reboot was not.
- **A connection that is open when the switch is armed is reset** (stateless block, by design), including connections of
  programs the person cares about; on the runner this also cut the runner's own link to GitHub for the length of the test.
- **pf can only tell TCP and UDP sockets by group.** The service's ICMP is not exempt; a root process that sets its own group
  passes; the probe was one ordinary process, one destination, IPv4. No second user's process and no IPv6 probe.
- **A customised `/etc/pf.conf`** that lacks the `com.apple/*` anchor line makes the switch refuse to arm.
- **Names.** `/etc/resolver` files are read by the system resolver (`getaddrinfo`, Safari, curl); tools that do their own
  DNS (`dig` without `@`, `nslookup`) do not use them. The service's own lookups of a host name under lockdown with the
  tunnel down were not tested (the test console is at a numeric loopback address). A VPN or another client that also writes
  `/etc/resolver/mesh` makes the names report "not set up" instead of being overwritten.
- **Relay fallback not tested on macOS** (the code is the shared code; no run blocked UDP), no remembered network
  (no gateway identification on macOS), no Wi-Fi name.
- **Intel** is cross-built and vetted, not run. One virtual machine, one network card, macOS 26 only; sleep and wake,
  changing networks and a real Mac were not tested. The keys are in a root-only file store, not in the Keychain or the
  Secure Enclave.
- **No interface.** There is no menu-bar app or window; `neronet-appctl` is the interface, as on Linux.

## Addendum (December 2026): the Android app as a node, first slice

Status: built and measured in an emulator on a disposable runner; not released, not on a phone. The profile mode of the
app (ADR 0035) is untouched; the new mode is beside it, behind a button on the home screen: "Accedi con NeroNet".

The app signs in with a device code, joins the mesh as its own device and runs the node of `pkg/meshnode` in its own
VPN service. It is the same core as the other apps (`pkg/clientcore`: sign-in, the connection order, the exit
choice); what is Android's own is the edge. Everything below was run on the GitHub Actions `ubuntu-latest` runner
(KVM, an Android 14 / API 34 `x86_64` Google APIs emulator, `reactivecircus/android-emulator-runner` pinned by SHA),
workflow `android-e2e.yml`. No emulator and no Android SDK were installed on a developer's computer: the library and
the APK are built in containers (`clients/android/build-aar.sh`, `build.sh`).

### What is built

| Part | How |
|---|---|
| The library | `pkg/mobile`, a small surface for gomobile: `NewNode`, `SignIn` (the code and the approval address show in `Status`), `Start` with the descriptor of the interface, `Stop`, `Status` (phase, connected, `udp` or `relay`, overlay address, exit and its state), `ListExits`, `ChooseExit`, `SetProtector`, `SetUnderlyingDNS`. Built by `clients/android/build-aar.sh` in the SDK image of `build.sh`: Go 1.26.11 from go.dev checked against a SHA-256, NDK r27c from sdkmanager, gomobile at the version of `clients/android/gomobile/go.mod` (a module of its own, so gomobile is not a requirement of the shared Go module and the other builds resolve what they resolved before). The tests of `pkg/mobile` run first, on the versions that ship. The `.aar` is `app/libs/neronet-mobile.aar`, never committed. |
| The interface | The VpnService makes it and hands the node its descriptor (`detachFd`); `tun.CreateUnmonitoredTUNFromFD` makes the device. The data plane takes it as `Config.ExternalTUN` and makes, names, addresses and routes nothing. The plan is `VpnPlan`: the overlay address as /32, the mesh prefix (100.64.0.0/10) as the only route, **0.0.0.0/0 and ::/0 only when an exit is chosen**, DNS 100.100.100.100, the search domain `mesh`, MTU 1280. |
| Keeping the node out of its own tunnel | Android has no packet mark an app may set. `pkg/sockmark` has a `Protector` (`VpnService.protect`) applied to every socket opened through it (the console, the relays, the STUN probes), and `ProtectBind` for the two sockets of wireguard-go's UDP bind (`PeekLookAtSocketFd4/6`, which exist only in Android builds). A socket the system will not protect is not opened. Go has no `/etc/resolv.conf` on Android, so the node's own lookups go to the resolvers of the network through protected sockets. |
| One interface, several starts | The connection order may bring the node up on UDP, stop it and bring it up on the relay, and the app must not lose its VPN in between. `hostTUN` owns the real device for the whole VPN session and lends it to the node in sessions; closing a session never closes the device. One reader serves it for good. |
| Mesh names | Android sends the DNS of every app to the VPN's server, so a query to 100.100.100.100 enters the interface and the same reader answers it: a mesh name from the netmap in force, an unknown name under a mesh domain NXDOMAIN and never asked of any other resolver, any other name relayed to the resolvers of the network through protected sockets, and, **with an exit chosen, not answered here at all**: the query goes on through the tunnel and the exit's resolver answers it, so nothing is resolved around the exit. |
| The exit, and the interface | The exit is read from the console at every connection, so it may have changed under an interface planned for the other. `Start` takes whether the interface carries everything; if the exit says otherwise it stops and returns `ErrExitChanged`, and the app makes the interface again, once. A tunnel with the host's interface answers `ErrHostMustReconfigure` when an exit starts or ends on a live tunnel, since the host owns the routes. |
| The app | `node/` (engine boundary with a fake for the tests, the repository, the plan), `system/NeroNetVpnService.kt`, `ui/node/` (the screen and a line on the home screen that says where the node is), Italian and English copy in plain words. The console address is typed once; the code is shown and the approval page opens in a Custom Tab. The secret that encrypts the node's key store is 32 random bytes wrapped by a key in the Android Keystore (`SecretVault`), not derived from the phone's name. |
| For the test only | `E2eActivity`, in the debug build only: started by adb, it calls the app's own classes and answers in a JSON file. It stands in for the person's taps. |

### What is measured

Workflow `android-e2e.yml`, script `scripts/ci/android-app-e2e.sh`: PostgreSQL 16 in a container, the console's Node
backend (in-memory state bus, as on the macOS run), one mesh node as the peer (`-overlay-echo-port 9999`), a derp-v2
relay listed by the console and allowed by the organisation, a CA of the run, and a TLS front for the console (as nginx
is in the real stack). The phone reaches the console and the relay through `adb reverse`. The VPN permission is given
with `appops set ... ACTIVATE_VPN allow` before the test; the code is approved through the console API as an
administrator, as in the Windows and macOS scripts.

| Claim | Measured |
|---|---|
| Sign-in by code | the app asked the console for a code and showed it; the approval page is on the console (`/collega#code=`); after the API approval the app was enrolled as a node with the mesh address 100.64.0.2, about 5 s |
| The VPN is up | Android lists one VPN network, `tun0` holds `100.64.0.2/32`; the app reports `CONNECTED`, method `RELAY`, and no "nobody answered yet" flag, i.e. a peer completed a WireGuard handshake over it |
| The way the packets travel | UDP is tried first (8 s) and left, then the relay (24 s and 29 s from the command to connected in the two runs); reconnecting after a disconnect, 15 s in both. Direct UDP could not be shown: see below |
| The peer by address | real TCP from the app's process to `100.64.0.1:9999` through the VPN, mode byte `E`, the text echoed back, at the first try |
| The peer by name | `<name>.mesh` resolves to `100.64.0.1` with the system's own resolver (`InetAddress`, answered inside the interface) and real TCP to it echoes; an unknown `.mesh` name does not resolve; `example.com` still resolves (relayed to the network's resolver) |
| Disconnect | the node is `DISCONNECTED`, no VPN network, no mesh address on any interface; the peer is no longer reachable; a second connect (no new sign-in) reaches the peer again, and a second disconnect leaves no VPN |
| Two Go runtimes in one process | after the node had run, the WireGuard library's own Go runtime (`libwg-go.so`, profile mode) was loaded in the same process and answered its version; the node still answered afterwards |
| Size | the library is 9.8 MB (10299362 bytes: `libgojni.so` 13.4 MB for arm64-v8a, 14.4 MB for x86_64). Debug APK 26.7 MB (27961387 bytes, was 23.3 MB; the budget is now 28.0 MB, was 24.0 MB). Release APK 9.4 MB (9381218 bytes, budget unchanged at 14.0 MB). Stored as the system prefers (uncompressed and aligned) the release APK was 34.7 MB, so the native libraries are compressed in the APK (`useLegacyPackaging`), which costs the same space on the phone again, and the library has no 32-bit Arm build (12.7 MB less) |
| Unit tests | Go: `go test -race` of `pkg/mobile` (built packets and their checksums, mesh and unknown names, relay and SERVFAIL, the exit passing queries on, truncation, sessions that keep the interface, the system taking the VPN away, a reopened state, another secret refused), of `pkg/sockmark` (protect on dial and listen, a refusal, a bind with one or no socket), and of the host-interface mode of `clientcore`. Kotlin: 16 tests of the repository, 7 of the plan, 12 of the screen model and 6 of the screen, the 336 existing tests still green (377 tests in 55 classes in all) |

The first run of the end-to-end test (46555762541) was red where it should have been: everything up to the data path
passed, and the peer was not reached. The peer's log said it dropped the phone's packets "from addresses no peer
declares". The emulator's NAT gives every UDP flow a new source port, a mesh node takes a peer's packets only from an
address the netmap declares, and the phone declares none: on this emulator (API 34) the node's own log says
`Could not enumerate interfaces for endpoint discovery: route ip+net: netlinkrib: permission denied`, so its address
discovery returns nothing. That is what a phone on a mobile network looks like, and
its way in is the relay: the stack got a relay, and the test now expects it.

Found on the way: `tundev_linux.go` also builds for `GOOS=android` (the `linux` tag holds) and would have tried to make an
interface by name; the 32-bit Arm library and the uncompressed native libraries would have taken the release APK to
34.7 MB; the first `android.yml` run failed on a dependency download from Maven Central and passed on its re-run.

Run ids on this branch, green: `android-e2e.yml` 46558638448 (push) and 46559942609 (manual, `workflow_dispatch`), both on head b0eb5a9, every step and every check (28 PASS lines in the whole job and no FAIL, both times); `android.yml` (unit tests, debug and unsigned release builds)
46555762469 (head dc4c40a, second attempt after a failed download) and 46558638258 (head b0eb5a9). `android-e2e.yml` 46555762541
(head dc4c40a) is the red run above.

### What is not done

- **Direct UDP was not measured on Android, and the phone cannot receive it.** (ADR 0044 changes this: a peer learns the phone's address from an authenticated handshake, and the phone no longer waits 8 s for a path nobody can dial. What follows is the state when this addendum was written.) It declares no endpoint to the console
  (the interface list is refused with `netlinkrib: permission denied`, above) and does no STUN, so a peer drops its UDP packets, and every
  connect spends the 8 s of the UDP wait before it moves to the relay. A phone on the same network as a peer, or with a
  public IPv6 address, would be reachable directly if the app gave the node the addresses of `ConnectivityManager`
  (not done), and one behind a NAT that keeps ports needs the STUN of the node agent (not wired here).
- **The relay worked, on a runner, with one relay.** The return from the relay to UDP, a relay that is blocked as well,
  and a network change while connected (Wi-Fi to mobile) were not run. The node's sockets are protected and follow the
  default network, but the resolvers are read when the app connects, not when the network changes. No remembered network
  per Wi-Fi: an app cannot read the gateway or the SSID the way the desktop apps do, so the node is told none.
- **Always-on and lockdown through the system setting** ("Always-on VPN", "Block connections without VPN") were not
  tried. The service starts the node when the system starts it without an action, which is what always-on does, but
  nothing was run, and a lockdown with the node down blocks the phone's network until the app brings it up.
- **Exit on Android: built, never run against an exit.** The plan, the restart when the choice changes, the DNS that
  goes on to the exit, the 0.0.0.0/0 and ::/0 routes and the list and choice on the screen are unit-tested; no exit node
  was in the stack, so "nothing leaves beside the exit" was not measured, the way the Linux scenario measures it.
- **IPv6 overlay** is not carried: the interface has the IPv4 mesh address only.
- **The screens were not driven by taps on an emulator.** `E2eActivity` stands in for them, and the VPN permission was
  given with `appops`, not at the system's dialog. The Compose screens are tested with Robolectric. The Custom Tab, the
  consent dialog and the 12-and-later notification flow of the profile mode were not exercised for the new mode, and
  the new mode has no notification and no Quick Settings tile of its own.
- **The release APK was built, not run.** It is unsigned and R8 rules keep the classes the native code finds by name
  (`proguard-rules.pro`); only the debug build ran in the emulator. The signed release job of `android.yml` was not run
  and its key and environment were not touched.
- **No Play Store.** An AAB, the data-safety form, a foreground-service declaration if one is needed, and the review.
  A 32-bit Arm phone has no library: the NeroNet screen says it is not available there and the profile mode works.
- **Keys.** The node's key store is an encrypted file in the app's private directory; the secret that opens it is in the
  Keystore (hardware-backed where the phone has it, not checked), the node's keys are not themselves Keystore keys.
- **Licences.** The licences screen names the largest parts of the node (gVisor, the Go libraries, the Tailscale relay
  client); the other modules in `go.sum` are not each given an entry yet.
- **One emulator, one Android version, one network.** API 34 `x86_64` only; no real phone, no ARM, no cellular network.

## Addendum (December 2026): the key store secret is random and platform-protected

**What was wrong.** `FileKeyStore` derived its AES-256-GCM key (HKDF-SHA256 over a per-store salt) from the
machine's id or its name. Anyone who could read the key files and knew or guessed the name could open them: the
salt sits next to the files, so the name was the only secret.

**Decision.** The secret the key is derived from is 32 bytes from `crypto/rand`, created once per key store and
protected by the platform. The key store's own directory (`<state>/keys`, with `tpm_sealed/` and `enclave/` below
it where those backends are used) holds it, so it is on the persistent volume with the keys and never in an image.

| Platform | Where the secret is |
|---|---|
| Linux | A systemd credential named `keystore.secret` (`LoadCredentialEncrypted=` or `LoadCredential=`, read from `$CREDENTIALS_DIRECTORY`) when the unit has one, nothing is written then; otherwise `keystore.secret`, created with `O_EXCL` through a synced temporary file linked into place, mode 0600, owned by the running user. A secret file with another mode, owner, type or length is refused, not used. |
| Windows | `keystore.secret` holds the secret protected with DPAPI in machine scope (the service runs as SYSTEM) and a fixed entropy string for this purpose; the folder's ACL admits SYSTEM and Administrators only. |
| macOS | The same root-only file as Linux. The System keychain needs the Security framework, which needs cgo; the macOS build here is cross-built with cgo off, and the `security` tool would put the secret on a command line. So it is a file in the root-only state directory until the daemon is built with cgo. |
| Android | Unchanged: 32 random bytes wrapped by the Android Keystore, handed in through `NewFileKeyStoreWithSecret`. |

The Windows app's default store is `DPAPIKeyStore` (one DPAPI blob per key, no file key); the file store is its
fallback and is covered by the same secret. `sovereign-node`, the gateway and `meshnode` do not use this key store
(they keep their own 0600 files), so nothing in the gateway container or its compose files changes; a container that
ever opens a `FileKeyStore` must mount the directory on its persistent volume, where the secret is created.

**Migration.** A store written the old way is opened with the old derivation, once. Key files are named by a hash
of the alias and the alias is part of what GCM authenticates, so the files cannot be listed and converted in one pass;
each key is converted the first time it is read: decrypted with the old key, written under the new key to a
temporary file, synced, renamed over the old one. New files begin with a four-byte header, so the files still in the
old format can be counted. When none is left, `.keystore_v2` is written and the old key is dropped from memory; with
the marker present, or in a store that never had an old file, the machine-name derivation is not computed at all and
a file planted in the old format is refused. Until then (the store has keys that were never read) the old derivation
stays available to open them. A crash half way leaves a mix that the next start finishes.

**Not covered.** The secret file is protected by file permissions only on Linux and macOS: root on the machine, a
backup of the state directory or a snapshot of the disk still yields keys and secret together unless the Linux
credential is used. Windows machine scope lets any process on the machine open the blob; the folder ACL is the guard.
The macOS keychain is not used. A deployment that adds the Linux credential after the first start must put the bytes of
the existing `keystore.secret` into it, or the keys already stored cannot be opened.

## Addendum (December 2026): downloadable apps for one deployment

Goal: the Linux and the Windows app can be downloaded from the console's download page and used with a double
click, without the person typing the console address or a CA.

### Where the deployment's values live, and why

The repository is public, so no real host name is committed. The console address and the CA the app pins are two
**public facts of one deployment**, not secrets, and they differ between deployments. They are therefore kept as
GitHub **variables** (not secrets) of the repository (or of an environment) and baked into the artifacts by the
release jobs:

| Variable | Needed | Meaning |
|---|---|---|
| `NERONET_CONTROL_URL` | for the downloads job | `https://host[:port]` of the console, no path |
| `NERONET_CONTROL_CA_PEM` | no | PEM text of the only CA trusted for it (certificates only; a private key is refused). Unset when the console's certificate chains to a public root |
| `WINDOWS_CERT_SHA1`, `WINDOWS_TIMESTAMP_URL` | signing only | as before, variables of `windows-release`; the PFX and its password stay secrets |

Why baked in the artifact and not fetched at first start: the app must know whom to trust before it talks to anyone;
a configuration fetched from a console would be trusted on first use, which defeats pinning. A value baked at build
time travels with the checksum-verified file.

**Both builds are generic when the values are not set.** `build-neronet-app-package.sh` and `build-msi.ps1` produce
exactly the previous package and MSI (the MSI still refuses to install without `CONTROLURL`). The downloads job,
whose purpose is a configured download, stops with a message if `NERONET_CONTROL_URL` is missing.

**Precedence is the same on both systems: what the person says beats what the previous install had, which beats
what the build baked in.**

- *Linux.* One code path, `scripts/dev/build-neronet-app-package.sh` (the release build and
  `test-neronet-app-deb.sh` both run it; version from `git describe` made valid for dpkg, as for the gateway package;
  amd64 and arm64; `SHA256SUMS`). A configured package adds `/etc/neronet-app/deployment.env`
  (`NERONET_APP_CONTROL_URL`, and `NERONET_APP_CONTROL_CA=/etc/neronet-app/console-ca.pem` when there is a CA) and
  `console-ca.pem`, all **conffiles**, so an administrator's edit survives an upgrade and purge removes them. The
  unit reads `deployment.env` (optional, `EnvironmentFile=-`) **before** `appd.env`; systemd lets a later file
  override an earlier one, so a line in `appd.env` wins. `appd.env` no longer carries an empty
  `NERONET_APP_CONTROL_URL=` line (an empty value there would override the default; the app treats an empty value
  as unset, so the generic package behaves as before). The CA is a separate file, not a line of text, because the
  app takes a path (`-control-ca`). Pointing the app at another console means also setting
  `NERONET_APP_CONTROL_CA=` (empty, system roots) in `appd.env`, or the deployment's CA stays pinned.
- *Windows.* `build-msi.ps1 -ControlUrl -ConsoleCa` (or the two environment variables) pass the WiX preprocessor
  defines `DefaultControlUrl` and `ConsoleCa`. The default is applied only when neither the command line nor the
  registry of a previous install gave a console (`SetProperty` with the conditions `NOT CONTROLURL AND NOT
  PREV_CONTROLURL`), so an upgrade never replaces the console the person chose. The CA is installed as
  `console-ca.pem` beside the program and passed to `neronet-appd install` as `-control-ca`, but **only while the
  console in use is the baked one**: a CA for one console must not silently pin another. A new optional property
  `CONTROLCA` (a PEM path) pins a file of the person's own for an explicit console.

The build refuses what is not a console address or a CA: `http://`, a path or spaces in the address, anything but
`CERTIFICATE` blocks in the CA (a private key pasted by mistake never reaches a public download).

### The downloads job

`.github/workflows/downloads.yml`, `workflow_dispatch` only, every job guarded to `refs/heads/main`: `linux` (the two
`.deb` through the shared script, `NERONET_ENGINE=docker`), `windows-unsigned` or, with the input `sign_windows`,
`windows-signed` (environment `windows-release`, the existing signing and verification in `build-msi.ps1`; it fails,
never falls back to unsigned, if the certificate is missing), and `collect`: every file is checked against its
`SHA256SUMS`, one `SHA256SUMS` is written for all, and `scripts/ops/publish-downloads.sh` writes `manifest.json` in
the console's format. One artifact, `neronet-downloads`. The manifest has one entry per platform, so the Linux entry
is the amd64 package; the arm64 package is in the artifact and in `SHA256SUMS` but not in the manifest.

The manifest gained an optional `signed` flag, written for Windows by `publish-downloads.sh` (`#signed`; unsigned by
default), so the page cannot claim more than the build did. `build-windows-release.ps1` checks the file's real
Authenticode status against the flag it will carry.

### The download page

Windows shows as available when the manifest has it; while `signed` is not `true` the line "Windows mostrerà «editore
sconosciuto»: è normale finché l'app non è firmata" is under it. Linux shows the command
`sudo apt install ./<file>` built from the published file name (only for a `.deb`). Copy follows the existing
download strings (Italian and English, parity test); the new lines are plain text in the existing list row, so the
page keeps its structure, headings and the 44 px targets; the axe test runs in both themes with Windows and Linux
listed.

### What was measured

- windows-app run 46662529364 (head d3bd000), green: the deployment MSI is built with a default console and CA; installed
  with no property, the service's command line carries the baked console; with an explicit CONTROLURL the service uses
  that console and the baked CA is not pinned for it; with CONTROLCA the person's own CA file is pinned. The existing
  e2e (sign-in, tunnel, names, kill switch, upgrade, uninstall) stayed green in the same run.
- scripts/dev/test-neronet-app-deb.sh: exit 0, every step PASS (shared build path, generic and configured packages,
  conffiles, explicit override, upgrade keeping a local edit, purge; arm64 built and inspected).
- scripts/dev/test-go.sh: exit 0. gitleaks v8.30.1 over a fresh clone: no leaks (901 commits). shellcheck at error
  severity over every tracked script: exit 0. check-links: 0 broken. actionlint 1.7.12 on downloads.yml, windows-app.yml
  and ci.yml: exit 0. test-publish-downloads.sh: exit 0.
- Frontend in node:22 with the CI steps: format:check, typecheck, eslint src/ui, build and budget exit 0; 104 test files,
  981 tests passed (including the new download-page lines and an axe check).

### What is not covered

- The downloads workflow was not run: it is `main`-only and was not run on `main` by this change. It was read by
  actionlint (1.7.12) and its collect step was run locally on made-up files, but the `linux`, `windows-*` jobs have
  not run as a whole, and the signing path remains unrun (no certificate).
- The configured `.deb` is tested with a throwaway CA and example.org, installed in a container without systemd: the
  unit's `EnvironmentFile` order is applied by a shell loop that reads the unit's own lines, not by systemd itself.
  Nothing connected to a console with the baked values.
- arm64 packages are built and inspected (architecture field, ELF machine type), not installed or run.
- A repair (`msiexec /f`) and an upgrade from an MSI that lacks the registry values are still not run; Windows
  ARM and a real PC are not covered.
