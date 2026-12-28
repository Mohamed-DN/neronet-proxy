# neronet-gateway

A NeroNet profile gateway for a Linux server with systemd and no containers: VLESS + REALITY,
sharing TCP 443 with the TLS service already on the host. Design and threat model:
ADR 0043. Packages are built for `amd64` and `arm64`.

Installing the package starts nothing, enables nothing, opens no port and changes no other
service or firewall. Everything below is an explicit step.

## One page: what it opens, what the host sees, how to remove it

| | |
|---|---|
| Opens | Nothing by itself. With the router (step 4): TCP 443 owned by nginx instead of the other service. Xray listens on `127.0.0.1:8445` only; the device SOCKS on `127.0.0.1:1081`. The node binds UDP 51820 on every address for the mesh data plane: leave it closed on the host firewall unless you want direct WireGuard peers. |
| Processes | `neronet-gateway-node` (user `neronet-gw`), `neronet-gateway-xray` (user `neronet-xray`), `neronet-443-router` (user `neronet-router`, only after the swap). No root, no capabilities, except `CAP_NET_BIND_SERVICE` for the router. |
| Limits | node 384 MiB / 150 % CPU (100 is one core), Xray 512 MiB / 100 % CPU, router 128 MiB / 100 % CPU; all with low CPU weight and idle IO class, so the host's other services come first. |
| The host sees | A gateway: after Xray decrypts a device's connection its traffic leaves from this host, so a root user here can read it, and can read Xray's REALITY key and the per-device secrets. It does not hold the fleet token, other nodes' keys or the console's data. |
| The router sees | The SNI of each connection, nothing else. |
| The other service sees | `127.0.0.1` as the client address once the router is in front. Use PROXY protocol on its side if it supports it. |
| Remove | `neronet-443-swap rollback`, then `systemctl disable --now neronet-gateway-xray.path neronet-gateway-xray neronet-gateway-node`, then `apt remove neronet-gateway`. `apt purge` also deletes `/var/lib/neronet-gateway`, `/etc/neronet-gateway` and the three users. |

## Install

```sh
sudo apt install ./neronet-gateway_<version>_<arch>.deb
```

## 1. Enrol the node (no fleet token)

In the console, create a pre-auth key for this gateway. Put it in a file the node removes after use:

```sh
sudo install -d -o neronet-gw -g neronet-gw -m 0700 /var/lib/neronet-gateway
printf '%s\n' 'PASTE-THE-KEY' | sudo install -o neronet-gw -g neronet-gw -m 0600 /dev/stdin /var/lib/neronet-gateway/enrol.key
sudo install -m 0644 control-ca.pem /etc/neronet-gateway/control-ca.pem
```

Edit `/etc/neronet-gateway/node.env`: `SOVEREIGN_CONTROL_PLANE_URL` (https), `SOVEREIGN_CONTROL_PLANE_CA`,
`SOVEREIGN_VLESS_PORT=443`. The control plane is reached over TLS verified against that CA; there is
no way to turn verification off. Never put the fleet token on this host.

## 2. Start

```sh
sudo systemctl enable --now neronet-gateway-node.service
sudo systemctl enable --now neronet-gateway-xray.path neronet-gateway-xray.service
```

Xray runs only while the node has written its configuration (the organisation allows the method and
this gateway has REALITY parameters); when the node removes the file, Xray stops.

## 3. Prepare the other service (you do this, we do not)

Give the service that owns 443 a second listener on loopback, for example `127.0.0.1:8444`, while it
keeps its public 443. Write two commands: one that makes it stop listening on public 443 (a reload with
the public listener removed) and one that gives it back. Test both by hand. The first one has to last over a
reboot: `apply` enables the router, which then takes 443 at every boot; `rollback` disables it.

A server swapped with an older package has the router running but not enabled, and after a reboot nothing would answer
on 443. Check with `systemctl is-enabled neronet-443-router`; `sudo systemctl enable neronet-443-router` repairs it.

## 4. Share 443

```sh
sudo install -m 0600 /usr/share/doc/neronet-gateway/examples/swap.conf /etc/neronet-gateway/swap.conf
sudoedit /etc/neronet-gateway/swap.conf
sudo neronet-443-swap plan
sudo neronet-443-swap apply          # dry run
sudo neronet-443-swap apply --yes    # does it; goes back by itself to what was there if a probe fails
sudo neronet-443-swap status
sudo neronet-443-swap rollback       # the way back, at any time
```

`/usr/share/doc/neronet-gateway/examples/nginx-sni-router.conf` shows the shape of the router
configuration the tool writes. nginx with the stream module is needed (Debian: `nginx` and
`libnginx-mod-stream`); the package does not install it for you.

## Logs

```sh
journalctl -u neronet-gateway-node -u neronet-gateway-xray -u neronet-443-router
```

## The relay (optional, off by default)

The same package carries the DERP relay (`sovereign-derp-relay`) as its own unit,
`neronet-gateway-relay`, under its own user `neronet-relay`. It shares TCP 443 through the same
router under its own name. Nothing starts until you enable it.

| | |
|---|---|
| Opens | Nothing of its own: the relay listens on `127.0.0.1:8447`; the router hands it the connections whose SNI is the relay's name. Its certificate is signed by the CA the nodes pin for the console (see step 2); certbot, and TCP 80 for it, only when the nodes trust public CAs. |
| STUN | Off in this package (`SOVEREIGN_RELAY_STUN_ADDR=off`), because the relay listens on loopback, where no node can ask. Nodes then learn no outside address from this relay, and two of them behind routers may stay on it. To turn it on see "Direct paths" below. |
| Limits | 256 MiB / 100 % CPU, low CPU weight, idle IO class. |
| The host sees | Ciphertext only: the relay forwards WireGuard packets between nodes and holds no mesh key. It sees which node keys connect and when, and their source addresses (127.0.0.1 behind the router). |
| Remove | `systemctl disable --now neronet-gateway-relay`, remove `RELAY_SNI` from `swap.conf` and run `neronet-443-swap apply --yes` again (or `rollback`). |

1. In the console create a relay and take its credential (`nrr1_...`). Put it in
   `/etc/neronet-gateway/relay/credential` (`root:neronet-relay`, mode 0640). Set
   `SOVEREIGN_RELAY_ADMISSION_URL` (https) and, if needed, `SOVEREIGN_RELAY_CA_FILE` in
   `/etc/neronet-gateway/relay.env`.
2. Get a certificate for the relay's own name that the nodes trust **the way they trust the console**.
   A node pinned to a control-plane CA (`SOVEREIGN_CONTROL_PLANE_CA`, the usual case) trusts only that
   CA for relays too, so a public certificate is refused and every node reconnects in a loop. Make the
   key here and have that CA sign it; the key never leaves this server:

   ```sh
   sudo openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes      -keyout /etc/neronet-gateway/relay/tls.key -subj "/CN=relay.example.org" > relay.csr
   # sign relay.csr with the control-plane CA (serverAuth, SAN DNS:relay.example.org), then:
   sudo install -o root -g neronet-relay -m 0644 relay.crt /etc/neronet-gateway/relay/tls.crt
   sudo chown root:neronet-relay /etc/neronet-gateway/relay/tls.key; sudo chmod 0640 /etc/neronet-gateway/relay/tls.key
   ```

   Only when the console itself has a public certificate and the nodes use the system roots, a public
   certificate works too, for example with certbot and the hook that installs it for the relay user:
   `sudo certbot certonly --standalone -d relay.example.org --deploy-hook /usr/lib/neronet-gateway/relay-cert-hook`
   (port 80 free while it runs, or `--webroot` / a DNS plugin).
3. `sudo systemctl enable --now neronet-gateway-relay`. The relay refuses every client until it has
   fetched its first admission snapshot, and refuses any key the snapshot does not list.
4. Add `RELAY_SNI=relay.example.org` to `/etc/neronet-gateway/swap.conf` and run
   `neronet-443-swap plan` and `apply --yes` as above; the probes then also check that the relay name
   reaches the relay.

### Direct paths

Two things let other nodes reach this server without the relay, also when you run no relay here:

1. UDP 51820 allowed in the server's firewall and in the provider's.
2. `SOVEREIGN_PUBLIC_ENDPOINT` in `/etc/neronet-gateway/node.env`, when `ip addr` shows only a private address. Most cloud
   providers translate the public one, and the server cannot see it.

What follows is for nodes behind home routers, which find each other with the relay's help.

Nodes ask for their outside address over UDP at the port of the relay's HTTPS address, 443. The router hands over TCP only,
so the relay has to listen on UDP 443 itself (nothing else may use it, for example HTTP/3):

1. `SOVEREIGN_RELAY_STUN_ADDR=0.0.0.0:443` in `/etc/neronet-gateway/relay.env`.
2. `sudo systemctl edit neronet-gateway-relay`, for a port below 1024:

   ```ini
   [Service]
   CapabilityBoundingSet=CAP_NET_BIND_SERVICE
   AmbientCapabilities=CAP_NET_BIND_SERVICE
   ```

3. Open UDP 443 in the firewall and restart the unit. Its log says "address discovery on UDP".

`/healthz` on the relay answers 200 only with a valid admission snapshot and 503 otherwise.

## The stand-in (optional, off by default)

The package carries `neronet-standin` as its own unit, `neronet-gateway-standin`, under its own user `neronet-standin`. When the
server at home is dark it goes on telling the devices about each other, and can block a device or a person. It adds nobody
([ADR 0097](https://github.com/Mohamed-DN/neronet-proxy/blob/main/docs/adr/0097-survival-mode.md)). It needs the judge
([its steps](https://github.com/Mohamed-DN/neronet-proxy/blob/main/judge/README.md)).

| | |
|---|---|
| Opens | Nothing of its own: it listens on `127.0.0.1:8449` and, for the relay, on `127.0.0.1:8450`. The router hands it the connections for its name. |
| Certificate | It asks Let's Encrypt itself, over port 443, and renews it. Port 80 is not used. |
| Limits | 256 MiB / 100 % CPU, low CPU weight, idle IO class. |
| The host sees | While it sleeps, a sealed box that it cannot open alone. While it stands in, the devices, their addresses and who may reach whom. Never a mesh key or the traffic. |
| Remove | Switch survival mode off in the console **first**. Then `systemctl disable --now neronet-gateway-standin`, remove `SOVEREIGN_RELAY_STAND_IN_URL` from `relay.env` and restart the relay, remove `STANDIN_SNI` from `swap.conf` and run `neronet-443-swap apply --yes`. |

1. Give this server a name of its own: an A record only (no AAAA: callers over IPv6 share the limits of one address), and no proxy of the DNS
   provider in front. The name stays in the public lists of certificates for ever, so it should say nothing.
2. Make its key. The command prints the public half, which goes into the console:

   ```sh
   sudo -u neronet-standin /usr/lib/neronet-gateway/neronet-standin -init -state-dir /var/lib/neronet-gateway-standin
   ```
3. Fill in `/etc/neronet-gateway/standin.env`: the judge, the key of home, the name, and your yes to the terms of the authority.
4. Start it, then share the port. The router tries the name before it keeps the change, so the program has to run first:

   ```sh
   sudo systemctl start neronet-gateway-standin
   sudoedit /etc/neronet-gateway/swap.conf    # STANDIN_SNI=the name
   sudo neronet-443-swap plan
   sudo neronet-443-swap apply --yes
   sudo systemctl restart neronet-gateway-standin
   ```

   When this fails the router goes on as before, without the new name. Do not use `rollback` to take the stand-in out: it gives the
   whole port to the other service. Remove `STANDIN_SNI` and run `apply --yes`.

   The first start could not get a certificate yet, because the port was not shared. The restart asks again at once.
5. With the relay on this server: `SOVEREIGN_RELAY_STAND_IN_URL=http://127.0.0.1:8450/v1/relay-keys` in
   `/etc/neronet-gateway/relay.env`, then restart the relay. Its connections stop for a few seconds.
6. Look: `sudo systemd-run --pipe --wait -p User=neronet-standin -p EnvironmentFile=/etc/neronet-gateway/standin.env -p Environment="NERONET_STANDIN_STATE_DIR=/var/lib/neronet-gateway-standin NERONET_STANDIN_LISTEN_ADDR=127.0.0.1:8449" /usr/lib/neronet-gateway/neronet-standin -check`
7. After a good test from the console: `sudo systemctl enable neronet-gateway-standin`. Until then a restart of this server leaves
   survival mode without its stand-in.

## Web pages over https (optional, off by default)

The package carries `neronet-door` as its own unit under its own user `neronet-door`
([ADR 0064](https://github.com/Mohamed-DN/neronet-proxy/blob/main/docs/adr/0064-https-door.md)). It opens web pages of
programs on this server, and of things in its home network, over https under their names, for the people chosen in the
console. Use it on a server at your home: whoever administers it can read what passes.

| | |
|---|---|
| Opens | No port. The node brings it the connections of the devices that may open a page, over a socket that only the two share. |
| Limits | 256 MiB / 100 % CPU, low CPU weight, idle IO class. |
| Remove | `systemctl disable --now neronet-gateway-door`, delete `/etc/systemd/system/neronet-gateway-node.service.d/door.conf`, `systemctl daemon-reload`, restart the node. |

1. Name the programs of this server that may have a page, in `/etc/neronet-gateway/node.env`:
   `SOVEREIGN_LAN_OWN_PROGRAMS=127.0.0.1:2342`. For things in the home network set `SOVEREIGN_LAN_NETWORKS` instead.
2. Give the node its door and start both:

   ```sh
   sudo install -D -m 0644 /usr/share/neronet-gateway/node-door.conf \
     /etc/systemd/system/neronet-gateway-node.service.d/door.conf
   sudo systemctl daemon-reload
   sudo systemctl enable --now neronet-gateway-door
   sudo systemctl restart neronet-gateway-node
   ```

3. In the console, **Access > Services**, "HTTPS pages": choose this server. NeroNet can get the certificate there too.
   With a certificate of your own, put `fullchain.pem` and `privkey.pem` in `/var/lib/neronet-gateway-door`
   (`neronet-door`, mode 0600) and restart the door.

The unit keeps the door from link-local addresses, where rented machines offer their metadata. In an unprivileged container
(LXC, for example) systemd may not load the filter for that and only warns: block `169.254.0.0/16` with a firewall rule
there. The door calls only the addresses the node offers in any case.

Going back to a package without the door: remove it first as in the table, or the node will not start.

## Links for somebody who installs nothing (optional, off by default)

`neronet-entrance` lets visitors from the internet reach a page of your home with a link, without a program and without an
account. It belongs on a rented server and passes bytes on: the door at your home ends the encryption and asks for the link,
and this server cannot read what passes. It never runs on the computer with the console or the one with the door.

| | |
|---|---|
| Opens | TCP 443 of this server, to everybody. The package changes no firewall. Whoever asks for a name that has no link now is closed without an answer; for the others the door says that the link is missing. |
| Learns | The names that are asked for and the addresses that ask. Neither is written down. |
| Limits | 128 MiB / 50 % CPU, 1024 visitors at a time, 64 from one address. |
| Remove | `systemctl disable --now neronet-gateway-entrance`, delete `/etc/systemd/system/neronet-gateway-node.service.d/entrance.conf`, `systemctl daemon-reload`, restart the node. |

TCP 443 has to be free. Where another program or the SNI router of this package has it, choose another server: behind a
router all visitors would come from one address, and share its 64 places.

```sh
sudo install -D -m 0644 /usr/share/neronet-gateway/node-entrance.conf \
  /etc/systemd/system/neronet-gateway-node.service.d/entrance.conf
sudo systemctl daemon-reload
sudo systemctl restart neronet-gateway-node
sudo systemctl enable --now neronet-gateway-entrance
```

Then choose this server in the console. Until an administrator does, and while there is no link, the node has no socket for
the entrance and every visitor is closed.

## NeroFS on this server (optional, off by default)

If NeroFS runs here too, one command lets it say what is wrong with the storage: a full disk, a disk that gives errors, a
late backup. The console shows it on the overview and rings the phones that have alerts on.

```sh
sudo neronet-nerofs on        # both sides; the gateway restarts, NeroFS does not
sudo neronet-nerofs status
sudo neronet-nerofs off
```

`off` changes nothing if NeroFS does not take it, for example because it is stopped: start it and run `off` again. If NeroFS
was removed, `off` cleans up this side alone.

They share the directory `/run/neronet`, where only the node writes and only NeroFS may enter. Names, paths and addresses do
not go there. If another NeroNet program on this server already keeps its state in that directory, the command says so and
changes nothing. Whose device is calling ([WHOIS](https://github.com/Mohamed-DN/neronet-proxy/blob/main/docs/WHOIS.md)) is not
part of this: the gateway runs without a network interface, so NeroFS sees its visitors as this server.

## The mesh exit (optional, off by default)

With `SOVEREIGN_ENABLE_EXIT_BRIDGE=true` in `node.env` this server registers as a mesh exit
(ADR 0032): the internet traffic of the devices an administrator assigned to it leaves from this
server, with this server's address. An administrator still has to choose the node as an exit in the
console; the setting is only your consent as the operator. It works for profile devices behind a
gateway and for devices that are direct clients of this exit.

| | |
|---|---|
| Opens | The node's WireGuard port, UDP 51820 (the port the netmap names), on every address, for direct clients and mesh peers. The package opens nothing in the firewall: until you allow that port the exit is reached only through peers that can already reach the node. AmneziaWG stays off (`SOVEREIGN_AWG_LISTEN` is unset). |
| Kernel | No IP forwarding, no masquerading, no capability: the exit is the userspace netstack. `/usr/lib/sysctl.d/10-neronet-gateway.conf` lets UDP sockets have 7 MiB queues (`net.core.rmem_max`, `wmem_max`); it goes with the package. Nothing to undo in `nftables`. |
| Refused | Loopback, link-local (169.254.169.254 included), multicast, fragments and anything but TCP and UDP, always. Private ranges unless an administrator allowed them for that device. The unit also sets `IPAddressDeny=169.254.0.0/16 fe80::/10`, which systemd enforces with cgroup BPF where the kernel supports it (our test VM does not, so only the setting is verified there; the userspace refusal is the tested one). |
| Limits | The node's: 384 MiB, 150 % CPU, low CPU weight, idle IO class. A busy exit is throttled before the host's other services are. |
| The host sees | The destinations and the volume of the devices that exit here (it is the exit), and your provider sees the traffic leave. Devices' traffic to the mesh is WireGuard-encrypted until the node. |
| Remove | Unset `SOVEREIGN_ENABLE_EXIT_BRIDGE` and restart the node: it never dials for a client again. Stopping the node stops every exit: nothing leaks, the clients' traffic has nowhere to go. |
