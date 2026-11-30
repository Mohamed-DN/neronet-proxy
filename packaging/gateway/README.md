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
| Limits | node 384 MiB / 50 % CPU, Xray 512 MiB / 100 % CPU, router 128 MiB / 50 % CPU; all with low CPU weight and idle IO class, so the host's other services come first. |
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
the public listener removed) and one that gives it back. Test both by hand.

## 4. Share 443

```sh
sudo install -m 0600 /usr/share/doc/neronet-gateway/examples/swap.conf /etc/neronet-gateway/swap.conf
sudoedit /etc/neronet-gateway/swap.conf
sudo neronet-443-swap plan
sudo neronet-443-swap apply          # dry run
sudo neronet-443-swap apply --yes    # does it; rolls back by itself if a probe fails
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
| Opens | Nothing of its own: the relay listens on `127.0.0.1:8447`; the router hands it the connections whose SNI is the relay's name. For the certificate, certbot needs TCP 80 (HTTP-01) or a DNS plugin (DNS-01), for a few seconds at issue and renewal. |
| STUN | Not offered: the relay does not implement STUN, so UDP 3478 stays closed and nothing here listens on it. |
| Limits | 256 MiB / 50 % CPU, low CPU weight, idle IO class. |
| The host sees | Ciphertext only: the relay forwards WireGuard packets between nodes and holds no mesh key. It sees which node keys connect and when, and their source addresses (127.0.0.1 behind the router). |
| Remove | `systemctl disable --now neronet-gateway-relay`, remove `RELAY_SNI` from `swap.conf` and run `neronet-443-swap apply --yes` again (or `rollback`). |

1. In the console create a relay and take its credential (`nrr1_...`). Put it in
   `/etc/neronet-gateway/relay/credential` (`root:neronet-relay`, mode 0640). Set
   `SOVEREIGN_RELAY_ADMISSION_URL` (https) and, if needed, `SOVEREIGN_RELAY_CA_FILE` in
   `/etc/neronet-gateway/relay.env`.
2. Get a certificate for the relay's own name. The package contains no secret and no account; for
   example, with certbot:

   ```sh
   sudo certbot certonly --standalone -d relay.example.org --deploy-hook /usr/lib/neronet-gateway/relay-cert-hook
   ```

   The hook installs the files for the relay user only and restarts the relay if you enabled it.
   Port 80 must be free while certbot runs (otherwise use `--webroot` or a DNS plugin).
3. `sudo systemctl enable --now neronet-gateway-relay`. The relay refuses every client until it has
   fetched its first admission snapshot, and refuses any key the snapshot does not list.
4. Add `RELAY_SNI=relay.example.org` to `/etc/neronet-gateway/swap.conf` and run
   `neronet-443-swap plan` and `apply --yes` as above; the probes then also check that the relay name
   reaches the relay.

`/healthz` on the relay answers 200 only with a valid admission snapshot and 503 otherwise.
