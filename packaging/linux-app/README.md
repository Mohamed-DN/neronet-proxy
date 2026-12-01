# neronet-app

The NeroNet app for Linux: `neronet-appd`, the service, and `neronet-appctl`, its command line.

Install, then edit `/etc/neronet-app/appd.env` (the user the app belongs to, and the console address unless the
package came with it: a package built for one deployment carries `/etc/neronet-app/deployment.env`, and
`console-ca.pem` when that console is pinned to a CA; a line in `appd.env` overrides `deployment.env`), then:

    sudo systemctl enable --now neronet-app
    neronet-appctl signin          # shows a code; approve it on the console
    neronet-appctl connect
    neronet-appctl state

The package never starts or enables the service, and replaces no file of another package.
It does not touch `/etc/resolv.conf`; the service does, while connected, and only through
systemd-resolved or resolvconf (see ADR 0040). Removing the package removes the kill switch and the
resolver entry the service may have left; purging also removes the keys in `/var/lib/neronet-app`
and `/etc/neronet-app`.

An unknown short name (`nas`, `printer`) is asked to the network's own resolver, as without NeroNet.
