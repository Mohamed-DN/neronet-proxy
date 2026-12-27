# Whose device is calling

A service on a mesh host can ask its own node which device an overlay address is, and which person that device
stands for. NeroFS uses it to decide whose files a caller gets. The code is `pkg/meshnode/whois.go`.

Turn it on with `-whois-socket /run/neronet/whois.sock` (`SOVEREIGN_WHOIS_SOCKET`) and, for a service that runs
under another account, `-whois-group <group>` (`SOVEREIGN_WHOIS_GROUP`). The directory must exist and be writable by
the node only. It is off by default and not available on Windows. NeroNet's app for Linux, in whole-computer mode, has it
on for its owner at `/run/neronet/whois-<uid>.sock`.

## Protocol

Connect to the socket and send one line, `{"v":1,"cmd":"watch"}`. The node answers with lines of JSON until the
connection closes:

```json
{"v":1,"type":"table","boot":"k3x","seq":4,"age_ms":120,"stale":false,"devices":[
  {"addresses":["100.64.0.5","fd00::5"],"node_id":"svrn-node-1","public_key":"…","kind":"person","person_id":"usr-7","person_source":"signed-in"},
  {"addresses":["100.64.0.9"],"node_id":"dev-2","public_key":"…","kind":"none","via":"svrn-node-3"}]}
{"v":1,"type":"alive","boot":"k3x","seq":4,"age_ms":2120,"stale":false}
```

`table` is always the whole table and replaces the one before; it comes at the start and after each change. If an
`alive` line names a `seq` or `boot` you have no table for, connect again. `alive`
comes every 2 s. `seq` grows by one with each table, within one `boot`. A list that is missing is empty. Ignore
fields you do not know.

On a computer whose screen is shared ([ADR 0057](adr/0057-remote-desktop.md)) the table also has `screen`: the computer's
`name` in the mesh, the `people` who may ask for the screen and their `devices`, each with `id` and `name`.

| Field | Meaning |
|---|---|
| `age_ms`, `stale` | Time since the control plane last confirmed that this table is the current one, by this computer's clock; −1 for never. Stale after 45 s, also when the control plane answers but its new table cannot be fetched |
| `kind` | `person` when `person_id` is set, otherwise `none`: a server, a shared device, or one not assigned yet |
| `person_source` | `signed-in`: the person signed in on the device's app. `assigned`: an administrator named them. `declared`: they added the device with a store app and said that only they use it. Others may follow: decide by `person_id` |
| `via` | The gateway a profile device comes through. It checks the device's key; this node sees only the gateway's |
| `forwards` | The device also carries other machines' traffic (exit, gateway, subnet router) |

## Rules for the service

1. Refuse an address that is not in the table, a `kind` you do not know, and `forwards` devices unless you have a
   reason not to.
2. Refuse new callers when the connection is closed, when `stale` is true, or when no line has come for 6 s.
3. When a device leaves the table, or its `person_id` or `public_key` changes, close its open connections.
4. Key what you remember by `public_key`, not by address. An address is never given to a second device, but a
   control plane restored from a backup may repeat one.
5. Listen on the overlay address only, and bind the socket to the overlay interface. The node vouches for packets that
   came through the tunnel, not for one that reached the host on another interface with the same source address.

`scripts/ops/restore.sh` does this by itself. After restoring the control plane's database in another way, raise the
versions above any that a node may hold, before the backend starts: `UPDATE mesh_epochs SET epoch = GREATEST(epoch, extract(epoch FROM now())::bigint)`. Nodes fetch the document again when the
version differs from theirs, and a restored counter could reach the same number with other people behind it.

A standby that takes over without the last changes of the primary needs the same.

Tested with up to 2000 nodes on one control plane process: one change then takes up to a minute to reach the last node,
and tables can be stale for part of it. With 300 nodes it takes about 2 s.

## Who the person is

The account a device was enrolled under is not used: for a pre-auth key or a profile it is whoever prepared it. An
owner or administrator names the person with `PUT /api/nodes/{id}/person` and `{"user_id": "usr-7"}`, or `null` for
nobody, which also holds against who signs in on the device. `{"user_id": null, "signed_in": true}` leaves it to who
signs in. Whoever adds a device with a store app can say that only they use it, for themselves and nobody else
(`only_me` in `POST /api/devices/profile`, `PUT /api/devices/{id}/only-me`); what an
administrator said stays, `null` included. The person must be a member of the device's organisation; an account that was
never put in one belongs to the default organisation. A device named for one person on which another has signed in
belongs to neither. A suspended account, or
one removed from the organisation, is nobody.
