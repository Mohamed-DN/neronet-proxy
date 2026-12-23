# NeroNet v4: administrator guide

What an operator does day to day, with the endpoints as they exist. The handbook
([`docs/HANDBOOK.md`](../HANDBOOK.md)) explains how each part works; this page is the
short version.

For internal CA certificates, ACME issuance and renewal, see
[Console and node certificates](tls-certificates.md).

## Access

| What | Where |
|---|---|
| Console | `https://127.0.0.1:8443` in the compose stack, TLS only. The development stack uses a CA from `scripts/dev/gen-certs.sh`; a deployment mounts its own certificate, key and CA under the same compose secret names (`console_tls_cert`, `console_tls_key`, `control_plane_ca`) |
| API | `http://127.0.0.1:8081`, also under `/api` through the console. The contract is [`api/openapi.yaml`](../../api/openapi.yaml); the server does not publish interactive documentation |
| First account | `admin`, password from `SOVEREIGN_ADMIN_PASS` in `.env` |
| Sign-in | `POST /api/auth/login`. Access tokens last 15 minutes; the refresh token is an HttpOnly cookie |

With `SOVEREIGN_MFA_MANDATORY=admins` (the production default) the platform
super-admin and every organisation owner and admin sign in with a TOTP code. An account
without an authenticator is taken through enrolment at its next sign-in, and shown its
recovery codes once.

## Nodes

### Enrolling a node

A node proves it holds its private key on every registration (ADR 0017). What
authorises a new key is one of:

- a pre-auth key from the console (`POST /api/preauth-keys`), given to the node as
  `SOVEREIGN_ENROLMENT_KEY` (`nnk1:<key>:<fingerprint>`, which also pins the control
  plane key); single-use keys are spent at first enrolment;
- the fleet token `SOVEREIGN_REGISTRATION_TOKEN`, for automated fleets.

An enrolled node re-registers with its key alone. Each node gets an overlay address
from `100.64.0.0/10` and its own credential for everything after registration.

### Adding a Linux server from the console

Devices, **Add device**, **Linux server or computer that is always on**. Give it a name
and paste the two commands on the server: the first builds the node image, the second starts it with
a key made for that server. The key works once, within 24 hours, and the window says when
the server has joined. The server needs Docker and must be able to open the console's
address. If the console's certificate is from your own authority, the window shows the
option that hands it to the container.

The container keeps its identity in the volume `neronet-node`: recreating it with the same
volume brings the same device back, also after its key was spent or withdrawn.

### Names

A device takes the name written on its key, and is renamed on its page. Two devices of one
organisation never share a name: a second `Office NAS` becomes `Office NAS 2`. A device
that joined with a key without a name, or with the fleet token, is `Go-Node-` and eight
characters of its key until it is renamed.

### Quarantine and revocation

| Action | Request | Effect |
|---|---|---|
| Quarantine | `POST /api/nodes/{id}/action` `{"action":"quarantine","reason":"..."}` | The node leaves every peer set within a heartbeat, and its credential stops working |
| Lift quarantine | `POST /api/nodes/{id}/action` `{"action":"lift_quarantine"}` | It comes back |
| Revoke | `DELETE /api/nodes/{id}` | The key is revoked and delivered to every node; the node cannot register again with it |

`scripts/dev/scenarios/overlay.sh quarantine` and `revoke` show both on a running
stack with real traffic.

## Access policy

Nodes of one organisation only ever peer with each other. Within an organisation, ACL
rules (`/api/acl/rules`) decide, first match wins; with no rule, the organisation's
`default_policy` decides (`open` or `deny`). A change reaches the nodes within one
heartbeat, 15 seconds by default.

What to know before writing a rule:

- **The first rule that allows something closes the rest.** On an open network everything
  is allowed until there is an enabled `ACCEPT` rule; from then on only what a rule allows
  passes. The form lists the connections a change would cut before you save it
  (`POST /api/acl/impact` in the API). It counts what the rules allow, not what is in use.
- **To close one device and leave the rest alone, use Protect a device.** It writes the
  rules that let the chosen devices in, the one that blocks everybody else, and, where it
  is needed, the one that keeps the others as they are, as one change
  (`POST /api/acl/rules/batch`).
- **A block works both ways.** Blocking every port from A to B also stops what B opens
  towards A, because A's answers are blocked.
- **Order.** The lowest number is judged first, from 1 to 65535; of two rules with one
  number, the older. ICMP has no ports.
- **Whose rule it is.** A rule belongs to the organisation of who writes it. Only the
  platform super-admin may name another in `organization_id`, or `null` for a rule of
  every organisation.

A policy test (`/api/acl/tests`) records what must keep working; a change that would
break one is refused.

### Services

**Access > Services** gives a name to something that runs on a device: photos, a shared
folder, a remote desktop. Choose the device, what it is, who may use it and until when.

- From the moment you save, only the people you chose can use that port of the device.
  Everyone else is kept out, also on an open network.
- An access with an end is removed by itself within seconds.
- A rule that blocks always wins. If somebody on the list still cannot get in, the page
  says why: a rule, another sub-network, a blocked device, or no device known to be theirs.
- Tick "Everyone can see it exists and ask to use it" to receive requests. They wait at the
  top of the page.

People find what they may use under **My devices**, with a button that opens it.

### Decoys

**Security > Decoys** puts a fake door on a device: a shared folder, a remote desktop, a
terminal. Nobody has a reason to open it. If a program that got into one of your devices
starts looking around, you see which device it was. Choose a device that is always on, and
something it does not really have.

- **Tried to use it** means that something connected and began to speak. If you do not know
  why, press "Block the device" first and check it afterwards.
- **Looked at it** means that something only opened the door. Programs that list the devices
  of a network do that too. For one of those, press "Ignore this device".
- There is nothing behind a decoy: no files and no program. Nothing is opened to the Internet.
- If a real program uses that port, the device leaves it alone and the page says so.
- Attempts are kept for 90 days.

Phones, and devices with an older NeroNet, cannot hold a decoy.

### When a device is not connected

Its page says why in words and what to try: it never reported to the console, it stopped
reporting, it is blocked, or its gateway does not answer. The Android app says whether the
console did not answer, refused the phone or does not let it into the network, or whether
no other device answered; on a computer `neronet-appctl status` says the same.

## Privacy

**Security, Privacy** lists what the server keeps about people and devices and until when.
Everybody who can sign in can read it, from the account menu too. The super-admin sets two
things there:

- **How long the log is kept**: 30 days, 90 days, 1 year or no end. A new server starts with
  90 days. A server that already had a log when it was updated keeps it for good until you
  choose. A shorter term deletes at once and cannot be undone. The integrity check still
  covers what is left.
- **Whether network addresses are written.** Without them the log says who signed in and not
  from where. The addresses of the open sessions are forgotten at once; those already in the
  log go when its entries reach their term.

Nothing is deleted while an organisation has a legal hold, or when the old part of the log was
altered: check it on the Log page first. Backups, downloaded logs and the copies sent to a SIEM
are not touched.

The web server's own log has no visitor addresses, and every service keeps about 30 MB of
logs. nginx still writes the address of a client that causes an error.

## Transports

The overlay is WireGuard (wireguard-go, userspace by default). The pre-shared key of
each pair rotates every two minutes; that rotation is classical cryptography. The handshake
between two nodes combines X25519 with post-quantum ML-KEM-768 when both can. Once every node
is updated, set `SOVEREIGN_POST_QUANTUM=required` on each to refuse tunnels without it.
Two nodes connect directly over UDP when they can, also behind home routers, and through a
DERP relay otherwise; a pair on the relay moves to a direct path as soon as one works. For
this a relay answers STUN on UDP at the same port number as its HTTPS address, so open that
port for UDP as well as TCP. See [ADR 0048](../adr/0048-direct-paths-and-relay-limits.md)
for the relay's limits and how to change them. AmneziaWG-style obfuscation exists in
the code and is not switched on by the node. There is no OpenVPN or VLESS transport.

## Availability and backups

The standard stack is one instance of each service. `docker/docker-compose.ha.yml`
describes a three-node Patroni cluster with HAProxy and two control plane instances;
it has not been exercised as a cluster, and Valkey in it is a single instance.
Periodic jobs run on the elected leader only.

The optional restic service takes encrypted backups every six hours and copies them
to a configured secondary repository. See [backup and restore](backup-restore.md)
for verification, recovery secrets, retention and the destructive test drill.
