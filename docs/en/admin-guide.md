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

**Settings** has five folders: *Devices*, *Connectivity*, *DNS*, *Identity and access*, *System*.
Beside each entry stands how it is set now, and each has a page of its own, such as `/settings/gateway`. **Search**
(Ctrl+K) finds them all, also by another word. The default rule is decided in **Access rules**, and the
notification channels in **Alerts**. A page with a change that is not saved says so and asks before you leave it.

## A server without a terminal

`neronet-server` installs a server and looks after it ([ADR 0054](../adr/0054-a-server-without-a-terminal.md)).
It comes with every release, for Windows, macOS and Linux. Until the first release, build it with
`go build ./cmd/neronet-server`; the images it needs are published by the release too.

1. Install [Docker](https://docs.docker.com/get-started/get-docker/) and open it once.
2. Open `neronet-server`. A guide opens in the browser.
3. Say where the network is used from. **From anywhere** needs a name that leads to your line, and TCP 80, TCP 443
   and UDP 51820 forwarded to the computer. **At home only** opens nothing to the Internet.
4. Choose user name and password. When the guide says that the server is ready, save the recovery sheet.

Open the program again to:

- **save a backup** on another disk. The server also makes backups by itself, on its own disk only;
- **update**: it makes a backup, then brings the server to the version of the program, on a copy of the data. What this
  means while it runs is [below](#what-happens-during-an-update). "Check for updates" downloads and checks a newer
  program when you ask, never by itself;
- **move the server**: on the new computer tick "Restore from a backup" and give it the backup and the
  recovery sheet. Switch the old server off first. With the same name, phones keep their profiles. Use a program at
  least as new as the old server's: an older one does not notice that it is, and would run on data it does not know.

Two more buttons, both off until you press them ([ADR 0077](../adr/0077-ways-in-and-out-as-buttons.md)):

- **Exit node** lets devices go out to the Internet through this computer. Then tick "All traffic through the network" when you add a
  device. Everybody who does it appears on the Internet with the address of your line. Switched off, those devices have
  no Internet until they are added again.
- **Connection protocols** opens two more ways in, for offices, hotels and countries that stop VPNs. One goes over
  the site's own TCP 443 and needs nothing in the router. The other needs UDP 51821 forwarded to the computer. The guide
  shows when somebody last came in through each: that is the only proof that it works, so try it from such a network, or
  from a phone on mobile data. A server that is only for the home does not have this button.

**A server that you started by hand** from the repository shows up when the guide opens: "Manage with this program" and it
has updates, backups, the home network and https pages as buttons ([ADR 0076](../adr/0076-taking-over-a-server-started-by-hand.md)).
Open the program with the account that started the server. The guide works on a copy: if something fails, or the power
goes in the middle, the old server starts again as it was. Afterwards the old one stays on the computer, switched off.
Do not start it from its folder again, and leave the folder where it is: the certificates are there. To go back, run
`docker compose -p neronet-server down` (`neronet-server-2` after an odd number of updates; the data stays, `stop` is not
enough, because the containers start again with the computer) and start the old containers, without what has changed since. With Podman, first
`systemctl --user disable neronet-server.service`, without `--user` as root.

On a machine without a screen, start it with `-from-another-computer` and open the printed address elsewhere. The
files are in `/var/lib/neronet-server` on Linux as root, otherwise in the `NeroNet/server` folder of the user's
settings. A setting you add to `.env` there is kept. A computer has one such server: from another folder or another
account the program refuses, and names the folder it found. If it finds data but
no folder, look for the account that installed the server first. Data whose folder is really gone can only be deleted,
with `docker compose -p neronet-server down --volumes` and the same for `neronet-server-2`.

### What happens during an update

The new version starts beside the old one, on a copy of the data, and answers nobody. The program checks that the people,
devices and rules are the same, that the data can be read and that the pages open. Only then does the new version take
over. If something is wrong, or the power goes, the old version starts again as it was, and the guide says why
([ADR 0078](../adr/0078-an-update-that-goes-back.md)). The site is away for some minutes, 45 at most.

- Devices that are connected stay connected. Those that go through a relay lose the connection about a minute after the
  site is gone, and get it back with it.
- Nobody can be removed, and an access that ends in that time goes on until the site is back. If a device was stolen just
  now, press **Block all access** in the guide: nobody gets in through this server any more, you included, until you
  press "Restore access". Remove the stolen device on the site before you do. Devices that already reach each
  other directly are not cut off by this.
- Opening the program a second time leads to the page that is open already.
- If the new version stops after it has opened, the old one does not come back by itself: people may have used the new one.
  The guide then has the button **Restore previous version**. What was done since is missing afterwards. It stays on
  the computer for seven days. People and devices that you removed since, and passwords that were changed, are as before:
  if there are any, press **Block all access** first, remove them once more on the site, and then let the devices in.
  The deletion of an account or a dead man's switch that was called off since is on again and waits a week: call it off again.
  Some apps may ask to sign in again.
- The data of the old version is deleted when the new one has made its first backup. Without a backup it is emptied after
  seven days. Deleted data can still be found on the disk by somebody who takes the disk out, so encrypt it if that
  matters to you.
- The containers are called `neronet-server` and `neronet-server-2` in turn. Some volumes, such as the backups and the
  identity of the gateway, keep the first name for good: do not delete what looks like the older one by hand.

### Room for fast transfers

Linux gives a UDP socket about 208 KiB unless told otherwise. A phone that reads a large file gets more than that at
once, and what does not fit is lost. The installer, the guide (as root) and the gateway package raise the limit; where
they may not, the guide shows the command and the node says so in its log. For a server from the repository:

```
sudo sh scripts/ops/udp-queues.sh apply
```

It raises what is too small, now and after a restart, and lowers nothing. Rootless Podman needs it most: the program
that passes its ports on takes the system's default. In a lab, bursts of 128 to 256 packets through it at 200 Mbit/s
lost 16 to 41 % before and none after ([ADR 0051](../adr/0051-direct-paths-and-relay-limits.md)).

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

Devices, **Add device**, **Always-on Linux server**. Give it a name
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

### Whose device it is

An owner or administrator can say on the device's page which person it belongs to. Services
on the network that ask their node, such as NeroFS, give the device that person's files
([Whose device is calling](../WHOIS.md)). A device on which somebody signed in with the
app belongs to them without being told. For a server or a shared device choose **Nobody**: then it belongs to
nobody whoever signs in on it, and opens nothing that is given to a person.

### Approving devices, and keys that expire

A device that joins with a pre-auth key waits until an administrator approves it
([ADR 0045](../adr/0045-device-admission.md)). Until then it reaches nobody and nobody reaches
it. Compare the fingerprint the device prints at start with the one the console returns
(`key_fingerprint`) before approving.

| Action | Request |
|---|---|
| Approve, also one that expired or was refused | `POST /api/nodes/{id}/approve` |
| Refuse | `POST /api/nodes/{id}/reject` |
| Key valid while the device is used, and `n` days after | `PUT /api/nodes/{id}/key-expiry` `{"lifetime_days":n}` |
| Key valid until a fixed date | `PUT /api/nodes/{id}/key-expiry` `{"expires_at":"2027-01-31T18:00:00Z"}` |
| Key never expires | `PUT /api/nodes/{id}/key-expiry` `{"expires_at":null}` |
| Let a device ask its home router to open its WireGuard port ([ADR 0083](../adr/0083-a-port-at-the-home-router.md)) | `PUT /api/nodes/{id}/router-port` `{"on":true}` |
| A pre-auth key whose devices need no approval | `POST /api/preauth-keys` `{"pre_approved":true}` |
| Replace a device's key; id and address stay ([ADR 0046](../adr/0046-node-key-rotation.md)) | `POST /api/nodes/{id}/rotate-key` |
| Replace keys older than `n` days (off by default) | `PUT /api/organizations/{id}` `{"device_key_rotation_days":n}` |
| The organisation's choice | `PUT /api/organizations/{id}` `{"require_device_approval":true,"device_key_lifetime_days":180}` |

Not held: devices enrolled before this existed, an app whose owner signed in and approved it, the
fleet token and `SOVEREIGN_BOOTSTRAP_PREAUTH_KEY` (a new value replaces the old key at the next start; removing the
setting ends it). Pre-auth keys issued before the update and not used yet
do need approval.

A phone with the WireGuard app counts as used when its gateway sees it connect. When it expires, the gateway drops it.

An expired device keeps its row and address; approving it brings it back. If the console is out of
reach, approve from the server:

```
docker compose exec backend node scripts/device-admission.js list
docker compose exec backend node scripts/device-admission.js approve <node id>
```

`SOVEREIGN_DEVICE_KEY_EXPIRY=off` on the backend stops expiry for the whole server.

### A device list the server cannot change

A node can check its peers against a list you sign yourself, so that not even someone who took over the server can add
a device ([ADR 0047](../adr/0047-signed-device-list.md)). It is optional, per node, and only for `sovereign-node`.

1. On your own computer open `neronet-sign`. A page opens in the browser and makes your key
   ([where to get the program](releasing.md)). Save a second copy on a USB stick. The key and its passphrase never go to the
   server.
2. In the console open **Settings > Device signing** and press **Sign on this computer**, then **Continue**. The program shows every
   change since the last list you signed. Compare the code of a new device with the one the device shows, leave out what you
   do not know, and sign. The signed list goes back to the console by itself.
3. Let the gateway obey it. On a server that `neronet-server` looks after, open its guide and give `owner-public.json` to
   "Device signing". It accepts the file only when the list is there, signed with that key, and has every
   device as it is now. On a server with containers that you start yourself, add
   [docker-compose.gateway-signed.yml](../../docker-compose.gateway-signed.yml). On any other node copy the file and set
   `SOVEREIGN_MEMBERSHIP_KEYS=/path/owner-public.json`, first with `SOVEREIGN_MEMBERSHIP_MODE=warn`. When the log shows no
   refusal, remove the second setting.

Sign again after adding a device, removing one, changing a route or an exit, or replacing a key. The console says who is
waiting. Until then a new device is refused. If something goes wrong, switch it off in the guide, or remove the setting on the
node and restart it. After a move to another computer the guide has it switched off.

**The console gives you the devices that it shows you.** A list signed from it leaves out devices in
[hidden segments](#hidden-segments) that are not open to you, and a node that checks the list then refuses them. Whoever uses
hidden segments signs the complete list, which only the server writes, and hands in the result as always:

```
docker compose exec -T backend node scripts/device-list.js > devices.json
neronet-sign devices.json
```

`--organization <id>` names another organisation, and `--out <file>` writes a file for its user alone. The file has the names of
the hidden devices too: keep it like the key.

- With a file: download the list in the console and drop it on `neronet-sign`. Or, in a terminal, run `neronet-sign devices.json`, and hand in `devices-signed.json`. The
  program keeps a copy of each list next to the key; on another computer, name the last one with
  `neronet-sign members -devices devices.json -previous FILE`. The same is at `GET`, `PUT` `{"bundle":"..."}` and `DELETE`
  `/api/organizations/{id}/device-list`.
- One key for several organisations, or a node that moves to another one: set `SOVEREIGN_MEMBERSHIP_ORG` to its id.
- A gateway with VLESS devices also needs `SOVEREIGN_VLESS_DEST`, the organisation's fallback server as `host:port`. A VLESS
  id is stored on the server, so a stolen database can enter as those devices. The same is true for a WireGuard key
  the console generated: prefer keys made on the device.

### Quarantine and revocation

| Action | Request | Effect |
|---|---|---|
| Quarantine | `POST /api/nodes/{id}/action` `{"action":"quarantine","reason":"..."}` | The node leaves every peer set within a heartbeat, and its credential stops working |
| Lift quarantine | `POST /api/nodes/{id}/action` `{"action":"lift_quarantine"}` | It comes back |
| Revoke | `DELETE /api/nodes/{id}` | The key is revoked and delivered to every node; the node cannot register again with it |

Whoever has a device that a person put in quarantine cannot add others, in any way, until an administrator lifts it.
This includes an enrolment key used on several computers: the refusal shows only on the new computer. It does not apply
to administrators, nor to a quarantine that NeroNet set by itself.

`scripts/dev/scenarios/overlay.sh quarantine` and `revoke` show both on a running
stack with real traffic.

### After removing a person or a device

A person's devices in [hidden segments](#hidden-segments) stop or change owner too. The console names them only to who has
their segment open, and the audit log does not name them. Somebody removed no longer opens any hidden segment of the
organisation: give theirs to somebody else first.

A removal ends the account, its sessions and apps, and the keys of its devices, for good. What it cannot end is a secret
the person may have copied: with one of these a **new** device can still ask to join. Change those they could have seen.

| Secret | What to do |
|---|---|
| Reusable pre-auth keys of other people | Revoke them and create new ones |
| `SOVEREIGN_BOOTSTRAP_PREAUTH_KEY` | Set a new value and restart the backend; the old one ends |
| `SOVEREIGN_REGISTRATION_TOKEN` (fleet token) | Set a new value on the server and on the machines that enrol with it |

Somebody whose account was deleted cannot sign in again through the organisation's identity provider. An owner lifts
this for everybody deleted so far with `DELETE /api/organizations/{id}/removed-sign-ins`.

### Blocking a user

**Access > Users > Network members > Block** keeps a person out without removing them. Their sessions and apps end at
once, their devices stop, the keys and invitations they made no longer count, and their file spaces close. Exits, relays
and gateways that others depend on stay on and pass to an owner.

**Unblock** only lets them sign in again. Their devices wait for your approval and a closed space is opened on the file
server: the page says what is left to do.

Whoever you remove stays under **Removed users**, at the end of the same page, until you press **Restore** or the account
is deleted. It is also where you find somebody you cannot invite because they already have an account.

### When somebody loses the phone with their codes

| Who | What they do |
|---|---|
| Still has a recovery code | Signs in with it, then **My account > Local sign-in > Change device > I no longer have the phone** |
| Has none left | An owner opens **Network members > Lost device** and confirms with their own password and a code of their own app. First they make sure, by voice or in person, that it is really that person who asks |
| Is an owner or a platform administrator | Whoever runs the server does it, with the command below |

```
docker compose exec backend node scripts/reset-authenticator.js <user name>
```

Every session of the person ends. The password alone then opens nothing but the setup of a new app, even where the app is
not mandatory. The person reads who did it and when, and for a day does not count as the second person for erasing an
organisation ([ADR 0074](../adr/0074-a-lost-phone-and-a-block.md)).

### Passkeys

Under **My account > Passkey** users add a passkey: they confirm with their password (and a verification code,
where the account needs one), then with the fingerprint, face or PIN of the device. From then on **Sign in with a passkey** is on the sign-in
page and opens the ordinary session without a name, a password or a code ([ADR 0099](../adr/0099-sign-in-with-a-passkey.md)).

- **What it needs.** The console opened by its name, over https, and that address in `CORS_ORIGIN`. At an address of numbers there
  are no passkeys, and one made at one name works at no other: whoever changes the name of the console adds them anew.
- **What ends them.** Removing one; a new password set by an administrator or on the server; taking the authenticator app
  away. Changing one's own password does not: the page shows those that stay.
- **"The passkey may have been copied"** in the log: that sign-in was refused. Have the person remove the passkey and add a new one.

### One sign-in for all Nero products

NeroNet can let people in through NeroID, the shared sign-in ([ADR 0069](../adr/0069-shared-sign-in.md)). It is off until a
platform administrator turns it on, and NeroNet works the same without it.

1. On the server of NeroID run `neroid-product add neronet https://YOUR-NERONET/oidc/callback`.
2. In the console, signed in with your password, open **Settings > Single sign-on (NeroID) > Connect NeroID** and enter the
   address the command printed beside `issuer`.
3. Compare the fingerprint of the key with that of `neroid-product show neronet`. If it differs, stop.
4. Copy the secret from `/etc/neroid/neronet.secret`, then delete that file.
5. People who have an account here connect it on **My devices**, or on **My account > Local sign-in** under their name at the top, with their password.
   Whoever goes to the shared sign-in first is asked whether they have an account here, so nobody gets a second one by mistake.

- **Who gets in.** People with one of the two NeroNet roles there: administrator of the organisation, or member. A change of
  role or a block reaches the console within 15 minutes.
- **A block there does not remove devices.** To cut off a person's devices, suspend or remove them here too.
- **Your own way in stays.** Owners and platform administrators can always use their password here, also when the shared
  sign-in is down. Other connected people cannot, unless you allow it. So a block there does not keep out
  owners and administrators: block them here too.
- **One person.** Somebody who can no longer sign in there gets their password way back in **Access > Users >
  Network members**: **Disconnect NeroID**. Whoever has no password here is given one in the same window.
- **Removing NeroID forgets whom it stopped.** Whoever must stay out has to be blocked in NeroNet itself first.
- **A new key.** When the shared sign-in gets a new signing key, nobody new comes in until you have compared and accepted it.
- **A link for people.** `https://YOUR-NERONET/entra?a=me` opens their devices, `/entra?a=dispositivo` the page that adds one. Whoever is
  signed in to NeroID gets there without pressing anything on the way. Good for a mail or a page of NeroID.
- **Turning it off** ends the sessions that came through it. People without a password here need one from you.

### When the last administrator cannot sign in

The password was forgotten, somebody else changed it, or the account is locked: the duress password of the only active
platform administrator locks it and removes its devices ([ADR 0060](../adr/0060-the-last-administrator.md)). Whoever runs
the server lets them in again there:

```
docker compose exec backend node scripts/unlock-administrator.js <user name>
```

Run it at home, or over a way in that does not depend on NeroNet: the apps signed in to this account are cut off from the
network until they sign in again.

The command prints a new password. Everything else that opened the account ends: additional passwords, passkeys, API keys,
links to services, commands in Telegram, the connection to the shared sign-in and all sessions. After signing in:

1. Choose a password of your own, then set up again what you need.
2. If somebody else had the account, look for what they left: other users, devices, Telegram chats and browsers that receive
   alerts. Check your own account too for a deletion date and a dead man's switch. The
   deletion leaves you at least 7 days, the switch its whole time.
3. Hidden groups open again for a new opening password with `scripts/hidden-groups.js`.

The authenticator stays the same. If that was lost or changed too, take it away with
[`scripts/reset-authenticator.js`](#when-somebody-loses-the-phone-with-their-codes).

While another administrator is active the command names them and does nothing: they can set the password in the console.
Where that account is not in good hands, add `--anyway`.

If the dead man's switch of the whole platform is armed, it went on running meanwhile and erases everything when it runs
out. The command says until when: sign in and check in to it straight away, or set it again.

### The dead man's switch of the whole platform

It erases everything on the server when nobody checks in to it in time. It is off until a platform administrator turns it on,
under **Nero Nuke > Dead man's switch**. That asks for their own password and for a phrase, which every check-in needs, and takes from 7 to
366 days. **Change** and **Turn off** are in the same place. Every platform administrator sees who set it and until when, gets
an [alert](#alerts-on-your-phone-or-computer) when somebody sets it or turns it off, and one each day when it is about to run
out, from a week before at most. The overview says so in red as well.
It goes with the account of whoever set it. Once it has run out it cannot be stopped: a server that is switched off
half way goes on when it starts again. Before that, the time in which the server was off for more than five
minutes is given back, because nobody could check in: whoever can keep the server switched off can also keep the switch waiting. A session has five attempts in 15 minutes to check
in, and five with the administrator's password. That password is also asked before another platform administrator is
created or deleted, before somebody's password is changed and before the hidden passwords are set.

What it erases, as does **Erase all data**: every organisation with its people, devices, rules and log, also under a legal hold.
Backups, the settings file, the logs of the server and what is stored on devices and file servers stay. The server is then
as new, and at its next start **the first password in its settings file is valid again**: put a new one there first.

### A person's own dead man's switch

It deletes your account and your devices when you do not check in in time. It is off until you turn it on under **My account**,
**Dead man's switch**, with your own password and a time from 7 days to a year; you turn it off there too. Both leave a line in
the log ([ADR 0101](../adr/0101-emergency-passwords-and-a-person-s-own-switch-on-a-page.md)).

- **Signing in counts as a check-in**, with your password, your unlock password or a passkey, or through the shared sign-in. So does **Check
  in** on the card. A console left open and an API key do not.
- **The duress password does not count**, although the page then shows a new date to whoever stands beside you. The time goes on
  until you sign in with your usual password. **Nor does what you create with it**: a password, a passkey or a connection to the
  shared sign-in. Once you are safe, ask an administrator for a new password, then choose your own and add your passkeys again.
- **The duress password does turn the switch off**, for real.
- **A passkey counts**: whoever makes you use your finger or your face postpones the time.
- **Whoever has your console open sees that it runs and can check in for you.**
- **A reminder** comes to your [alerts](#alerts-on-your-phone-or-computer) with a quarter of the time left, at most 7 days and at
  least 1 day before: "Account confirmation required". Only owners and administrators can turn alerts on. The card
  says so when no reminder reaches you: sign in in time.
- It does not delete the last platform administrator, nor the owner of an organisation that other people use. The time in which
  the server was off is given back.

### Deleting one's own account

Under **My account > Account deletion**, and on the page of one's own devices, everybody deletes their account with their own password:
now, or at the start of a day they choose. Until then the page shows the date; changing or cancelling it asks for
the password again. The duress password, and what is made with it, only changes what the page shows: an earlier date goes on
([ADR 0101](../adr/0101-emergency-passwords-and-a-person-s-own-switch-on-a-page.md)). Who sets a date and
who cancels it is in the audit log. The last platform administrator and the only owner of an organisation that others use are not deleted:
the page says so already when the date is set. A clock that may still be wrong after a power cut deletes nobody.

### Erasing an organisation takes two people

One owner or administrator asks for it and another approves, each with their own password. Both must have had their
account and that role for 24 hours before the request, and a password that nobody else has chosen in that time, so that one
person with two accounts is not two. People who sign in through the company have no password here: they sign out, sign in
again and do it within 5 minutes. The way they sign in must not have been changed in those 24 hours either.

The same page erases **all network data**, which only platform administrators ask for and approve. Before the request and before the
approval it shows what goes and what stays. The platform administrators stay, with their password, second factor and passkeys, and so
does the audit log, which names people ([ADR 0107](../adr/0107-what-an-erasure-deletes-and-keeps.md)). Everybody is signed out.
Survival mode has to be off, and an administrator who signs in only with NeroID sets a password here first. It is all or nothing: if
the power goes in the middle, nothing was erased and the request is still there.

The day starts again for an account that is opened again after a suspension. When somebody becomes an owner or
administrator, or gets a password from another person, the other owners and administrators who turned on
[alerts](#alerts-on-your-phone-or-computer) are told: that is the day in which to look into it.

The own password is asked in the same way before an owner deletes their whole organisation, which a legal hold prevents,
and before anybody deletes their account, now or with a timer or a presence check. Calling off a deletion set for a date needs it too, and so
does turning off your own presence check.

A server that was switched off longer than that erases itself a minute after it starts: see
[Backup and restore](backup-restore.md) before you start it.

**When updating:** earlier versions could stop half way for good. A switch that ran out like that stays off, that of the
platform and that of a single person. The page of the platform's switch, and
`GET /api/nuke/personal-dms/status` for a person's own, say that it ran out without effect. Set it again if you still
want it.

## Hidden segments

A hidden segment and what is in it are shown only to who opened it with their unlock password: on **Network map** or
**Network segments**, **Show hidden segments**, then **Hide hidden segments** when done. It belongs to the unlock passwords it was opened for, not to the
organisation ([ADR 0098](../adr/0098-hidden-groups-belong-to-opening-passwords.md)). Somebody else who runs the network, with
a password of their own, does not see it. It is hidden in the console, not in the network and not from whoever runs the server.

**Set, change or remove your unlock password** under **My account**, **Additional passwords**. **Change it with the hidden segments
open, or you will not see them again.** The console then goes back to the ordinary view: open them with the new password. The
other two passwords there destroy. The duress password, for owners and administrators, signs in as usual and deletes every hidden
segment with its devices. The Nuke password deletes your account and your devices, and the sign-in page answers as to a wrong one.
Neither deletes backups or copies on other computers, and their first use cannot be tested. The page never says which of them are
set. Where the module for these passwords is off, as with the `regulated` profile, the card is not there.

**Make a segment hidden** on **Network segments** while the hidden ones are open. It is then open to you.

**Share one with another person.** They are a member of the organisation and have set an unlock password. With the segment open,
as an owner or administrator, choose **Share** on it. The answer is the same whether it worked or not; the person sees the segment
the next time they open the hidden ones. A new unlock password of theirs, set from an ordinary session, loses it. **Stop sharing**
closes it for every password but yours.

**When nobody can open one any more**, whoever runs the server gives it back:

```
docker compose exec backend node scripts/hidden-groups.js list
docker compose exec backend node scripts/hidden-groups.js give <group id> <user name>
```

`list` shows every hidden segment, its devices and who opens it. After the update that brought this, the hidden segments belong
to the owners and administrators who had an unlock password then: look at the list once.

- **Deleting a hidden segment drops its devices into the default one**, where everybody sees them.
- Names of devices and services, and addresses, stay unique in the whole network, hidden ones included. A name that cannot be
  used is refused with the same words whatever the reason is.
- Changing the ways of connecting, or removing a gateway, warns about the devices that you see.
- With a [signed device list](#a-device-list-the-server-cannot-change), sign the complete one from the server.
- A rule can name the address of a hidden device, and whoever reads the rules reads it.
- The duress password for hidden segments destroys **all** those of the organisation, also the ones its owner cannot open.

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
- **A block is about who opens the connection.** Blocking A towards B stops what A opens;
  B can still open connections to A and get its answers. To cut two devices apart, block
  both directions, as the map does. A node that has not been updated yet still drops those
  answers too, so it blocks more, never less.
- **Priority.** The lowest number is judged first, from 1 to 65535; of two rules with one
  number, the older. ICMP has no ports.
- **Whose rule it is.** A rule belongs to the organisation of who writes it. Only the
  platform super-admin may name another in `organization_id`, or `null` for a rule of
  every organisation.

A policy test (`/api/acl/tests`) records what must keep working; a change that would
break one is refused.

### Devices of the same person

**Settings > Same-user devices** lets everybody reach their own devices without a rule for each
([ADR 0088](../adr/0088-devices-of-one-person.md)). It is off until you choose it. A rule that blocks always wins.

- Before you save, tick the devices that one person uses alone. The page shows who will reach whom. If everything passes without a rule
  now, you can close that in the same step. Do it before people from outside your home join.
- A device added later stays out until its person confirms it under **My devices** with a code of the second step, or you say on the
  page of the device whose it is. Choose "Allowed, confirmed by an administrator" if only you should. Somebody without a second step has to ask you.
- The person gets an alert when a device of theirs was let in, and takes it back with one tap.
- An exit, a gateway or a device that opens a home network can be reached, and does not reach the others by this. Whoever reaches a
  device that carries a network gets the way to that network too.
- It ends when the device changes hands, somebody else signs in on it, or it gets another key.

### Groups

**Access > Groups** puts people and devices under one name, such as "Family"
([ADR 0082](../adr/0082-groups.md)). Choose the group in a service or at either end of a rule: whoever you add later
is in there too, and whoever you take out is out at once.

- A person stands for all their devices, also the ones they add tomorrow.
- Before you add or take out somebody, the page shows which connections open or close. Taking a person out of a group
  that a rule blocks opens something.
- A group with no device in it lets nobody in. A rule that allows it still closes an open network to the rest, as every
  rule that allows something does.
- Somebody removed from the organisation leaves the groups. If a rule blocks one of them, put them in it again when they
  come back: the page names it when you remove them.
- A group in use cannot be deleted: the page says which services and rules use it.
- Somebody taken off a service may still get in through a group. The page says so and names the group.
- A file server that gives spaces to people takes no groups: its spaces are given one by one.
- Limits: 100 groups, 200 people and devices in each, 500 devices in all behind one group.

#### Administrators and All users

Two groups are always there and follow the roles of this organization ([ADR 0106](../adr/0106-groups-that-follow-a-role.md)).
**Administrators** holds every owner and administrator, **All users** every member. Nobody is put in or taken out by hand.

- When you change a role, invite, add or unblock somebody, the page first names what that opens and closes.
- A policy test can refuse what it opens, never what it closes. If a test fails after something was closed, you get an alert.
- With NeroID, whoever signs in for the first time becomes a member, so **All users** opens to them at once. If a policy test does not
  allow the role NeroID gives, they come in as a member, and an alert says why.
- Platform administrators who are not members of the organization are in neither.
- They cannot be in a rule that blocks.

#### A group filled from NeroID

A platform administrator can let NeroID decide who is in a group ([ADR 0089](../adr/0089-groups-from-neroid.md)). First run
`neroid-product reach photos on` on the server of NeroID, for the program that is called `photos` there. Then, on an empty group, choose **Sync from NeroID** and write the name of the key: `photos` for the group `nero_neronet_open_photos`. You sign in
with your password here for this, not with NeroID.

- Whoever has the key gets in when they sign in here, or within 15 minutes if they are signed in. They need the member role of NeroNet in
  NeroID as well, and a device of their own.
- Whoever loses the key is out within about five minutes, also with the console closed.
- If NeroID does not answer for an hour, you get an alert. After a day the group closes until it answers again. **Never let your own way in,
  or that to the server of NeroID, depend on such a group.**
- Nobody can be put in or taken out by hand, it gives nobody a role, and it cannot be in a rule that blocks.
- Turning the sign-in with NeroID off, or disconnecting a person, takes them out. They come back with their next sign-in.

### API keys

**Settings > API keys** lets another program, such as one for home automation, read a little of the network,
or send notifications through a bot
([ADR 0084](../adr/0084-keys-for-other-programs.md)). Tick what it may do, choose for how long, and copy the key into the
program: it is shown once.

| The program asks | It gets |
|---|---|
| `GET /api/connect/v1/devices` | `devices`: `id`, `name`, `kind`, `connected` |
| `GET /api/connect/v1/services` | `services`: `id`, `name`, `answers` (`true`, `false`, or `null` where nobody looks) |
| `GET /api/connect/v1/alerts` | `alerts`: `id`, `kind`, `since`, `about` |
| `POST /api/connect/v1/wake` | `202` when the computer of the key will be woken, within about 15 seconds |
| `POST /api/connect/v1/tell` | `202` when the message is taken: `title` (optional) and `text`, or `message` or `msg` |

- The key goes in the header `Authorization: Bearer nnk_...`, only over https, at most 60 times a minute.
- New fields and new kinds may appear: the program must pass over what it does not know.
- A key with **Send notifications** does nothing else and writes through one bot, 30 times an hour at most. Uptime Kuma and
  Apprise can use the address as a JSON webhook, with the same `Authorization` header.
- A key opens no device and changes nothing. What is in a hidden segment is told to no key.
- Whoever has the key for devices and watches for long can tell who is at home. If a key is lost, press **Revoke**.
- Waking works for things of a home network with waking ticked in their service.
- A key ends on its date, a year at most, and when the person who made it is blocked, removed or no longer runs the network.
  An alert says so two weeks before the date.
- Restoring a backup ends all keys. After you put back a snapshot of the whole machine, look at the list: a key you had ended
  since then works again.

#### Management API keys

With the type **Management** a program of yours, such as a script, a tool or an assistant, prepares changes for you. You read them and approve them with one press
([ADR 0108](../adr/0108-keys-that-prepare-changes.md)).

1. On the PC, start `powershell -ExecutionPolicy Bypass -File nero.ps1 connect https://neronet.example.org`. It shows a code and four words. The
   program is `tools/nero.ps1`, one file, nothing to install. Check it first: `Get-FileHash nero.ps1` must give the sum in `tools/nero.ps1.sha256`.
2. In **Settings > API keys > Create API key** choose **Management** and type the code. Compare the four words: they must be the same.
3. Give it a name, an expiration and, for each area, **None**, **Read** or **Edit**.

There is no secret to copy. The private half of the key is made on the PC, in its TPM where there is one, and never leaves it.

- **Changes wait under "Changes to approve" in the overview**, for a day at most, with an alert. Each list is done whole or not at all. If
  something it was based on changes in the meantime, nothing is done and the program has to ask again.
- One thing happens at once: taking an access away from somebody who does not run the network, ten times a day at most.
- **Every administrator can connect several programs**, each with its own key, name and permissions, up to 10 in an organization. To keep more
  than one key for the same computer user, set `NERONET_PROFILE` to a name of your choice before each command.
  These names are not a limit: every program of that computer user can use all of its keys. To hold a program to its own key, run it as
  another user or on another computer.
- **For another program of yours**, the requests and how they are signed are in [api/openapi.yaml](../../api/openapi.yaml), under `/manage/v1`.
- **For a program that decides by itself**, such as an assistant, let `can`, `get`, `try`, `plan` and `state` run without asking you each time. Let it ask before `do`, `connect` and `forget`.
- A list you reject comes back no more for a day, but one that differs in a letter can. If you don't know why a program asks, press
  **Reject and revoke the key**.
- No key reaches accounts, passwords, other keys, hidden segments or Nero Nuke. Rules, users, alerts and the log can only be read.
- The program receives what its key can read. Choose only the areas it needs.
- Other programs of the same Windows user can have that key sign too. If a PC is lost or infected, press **Revoke**.
- It works from the home network and through NeroNet, never from the internet.
- It ends on its date, after 90 days without use when it has none, when you press **Revoke**, when its creator changes the password, is
  blocked or no longer runs the network, and after a restore.
- While survival mode is on, nothing can be changed through a key.

### Services

**Access > Services** gives a name to something that runs on a device: photos, a shared
folder, a remote desktop. Choose the device, what it is, who may use it and until when.

Under "Assign to" choose groups, users or devices, as many as you need. A group is the quickest: put the photos under "Home", and
whoever joins "Home" later has them too. "Everyone on the network" opens it to every device. Everyone you chose gets access, or
nobody does when one of them cannot.

- From the moment you save, only the people you chose can use that port of the device.
  Everyone else is kept out, also on an open network.
- An access with an end is removed by itself within seconds.
- A rule that blocks always wins. If somebody on the list still cannot get in, the page
  says why: a rule, another segment, a blocked device, or no device known to be theirs.
- Tick "Allow requests" to receive requests. Everybody in the organization then sees that it exists. The requests wait at the
  top of the page.

People find what they may use under **My devices**, with a button that opens it. For a shared folder it shows the address
and the steps for each kind of device. Write the name of the folder on the file server, such as `NeroFS`, under "Shared
folder" of the service: the address then opens it at once.

**To give one person one thing**, open **Access > Users > Network members** and press "Grant access" beside them. Choose a
service, or write the address that opens at home (`https://192.168.7.60:8006`), and until when. The same page shows what they
have already, with "Revoke", and what would keep it from working: no device yet, a device that is not assigned to them, a
computer that is off, or an address that the gateway may not open (`NERONET_LAN_NETWORKS`, changed on that computer only).
Invite such a person with the role User: who administers the network can change accesses and rules. NeroNet opens the way; what a
person can do inside the program is set in the program.

Who misses something presses "Request access" under **Services** and writes it in their own words. It waits at the top of
**Access > Services**. One request at a time can wait, and ten a day.

Under each service is **Troubleshoot**. Four lines say whether a device of theirs is connected, whether they may use it,
whether the computer is on and whether the program answers ([ADR 0079](../adr/0079-why-a-service-does-not-open.md)). A button
sends it to you: it waits at the top of **Services** until you press "Resolve".

To look yourself, press **Test access** on the map and choose a person and a service. A line shows the way stop by stop, where
it ends, and a button that repairs it ([ADR 0093](../adr/0093-can-it-be-reached.md)).

**Every service has a name in the network**, such as `nerofs.casa.neronet`, that people open in
place of an address: `smb://nerofs.casa.neronet` in the Files app of an iPhone, for example. It
is made from the name you give the service, and you can write another.

- It works on every device of the network, also on a phone with the WireGuard app, with the
  profile it has. The gateway of the phones needs this version; until it is updated the card
  says so, and **My devices** goes on showing the name of the device.
- Only who may use the service learns the name. For anybody else it does not exist.
- The name leads to an address of the service's own ([ADR 0065](../adr/0065-address-for-services.md)), at the port
  its program has. Two shared folders behind one device are both opened without writing a port. This needs the new
  version on the device with the service and on the one that serves the phones; until then the name leads to the device.
- It goes when you remove the service. Nothing else can take it for 30 days, so that nobody who
  still has it saved ends up in the wrong place; the same program can have it back at once.
- You choose the ending in **Settings**: a private one such as `casa.internal`, or, if you run this
  NeroNet, a part of a domain of yours such as `casa.example.com`. Old names work for 30 days
  after a change. A web page opened by name still
  shows the browser's warning when its certificate is for another name, unless it opens over https as below.

#### Hours of an access

An access can hold only on chosen days and hours, for example the office computer from Monday to Friday, 9 to 17
([ADR 0091](../adr/0091-hours-of-an-access.md)). When you give an access, or approve a request, choose **Custom**
under **When**, then the **Days**, **From** and **To**. Choose nothing and it holds always.

- The clock of the place where you are when you give it counts, also across the change to summer time.
- A "To" before "From" goes over midnight and belongs to the day it began: Sunday 22:00 to 06:00 ends on Monday morning. When
  both are the same, it is a whole day from that time.
- The end date stays, and goes on counting.
- Outside the hours nobody gets in by that access, also in an open network. Whoever has another access without hours still gets
  in. The list shows **Closed now**.
- The person reads in **My devices** when it is open, for example "Open Mon-Fri 9:00-17:00", and not that they have no access.
- At the closing hour open connections stop too, within seconds.
- **While the server is off**, devices still close at the right hour, by their own clock. Opening again needs the server. This
  holds for devices updated to this version, including the gateway of phones with the WireGuard app: an older one keeps the
  access open until it hears from the server again, or for a day at most.

#### Web pages over https

One device can open the web pages of its services, and of the things in its home network, with the padlock and without
a browser warning ([ADR 0064](../adr/0064-https-door.md)). It is off until you choose the device.

It takes an ending in a public domain and a certificate for `*.` that ending. NeroNet can get this certificate and renew it
by itself, as below, or whoever runs the device puts the files there.

1. On a server that `neronet-server` looks after, open its guide, switch on the home network and then "Web pages at home
   with the padlock". On a server with containers that you start yourself, add [docker-compose.gateway-door.yml](../../docker-compose.gateway-door.yml) to the files
   of the gateway; its first lines say what to set. Nothing is opened towards the Internet. With the
   package `neronet-gateway` follow its [README](../../packaging/gateway/README.md). On another Linux server run
   `neronet-door` beside the node under a user of its own, and the node with `SOVEREIGN_DOOR_SOCKET`,
   `SOVEREIGN_DOOR_SERVICES` and, for the programs of that server itself, `SOVEREIGN_LAN_OWN_PROGRAMS=127.0.0.1:2342`.
   Give `neronet-door` a directory that only its user can open, with `-certificates`.
2. In **Access > Services**, under "HTTPS pages", choose the device and confirm with your password. Whoever
   administers it can read what passes: choose one in your home, not a rented server.
3. Below, press **Get certificate** for the certificate. You need a free account at [deSEC](https://desec.io), one for this alone, where NeroNet
   writes the proof that the names are yours, and a token of it with "Can create domains" and "Can manage tokens". NeroNet
   uses the token once and ends it; what it keeps can write only the proof. It then shows two records to add to your domain,
   once. Within a few minutes the certificate is there, and it is renewed when a third of its time is left. NeroNet never
   sees its key and never needs a key of your domain. If it cannot be renewed for three days, or
   the device does not take part for as long, you get an alert.
   With files of your own in the directory of the door those are used: press **Stop automatic certificates** then, or you get
   alerts for one that nobody uses.
4. Add a web page on that device or in its home network, or change one, and tick "Open with HTTPS". It opens at
   `https://photos.casa.example.com`; no longer at the port of its program. Who types the name without `https` is sent there.

In the container the pages are things of the home network. That computer itself stays closed, because the console and more
runs there: name a program of it that may have a page, such as `192.168.7.10:2283`, in `NERONET_LAN_OWN_PROGRAMS`
("Programs of this computer" in the guide of `neronet-server`, the port alone).
In `NERONET_LAN_OWN` goes that computer alone: the address of another machine there closes the services of that machine.

The second record says that only this NeroNet may get certificates for these names. Some providers add records that let
others do so too: Cloudflare does while it makes certificates for your domain. The console tells you and lets you go on.
It holds for everything under the ending: a program that gets certificates for a name there by itself is refused at its next
renewal. A device that had the door before keeps the certificate it has until that ends.
When you change the ending of the names, add the two records for the new one and delete the old ones. The names of your
services never appear in the public lists of certificates, the ending does.

**Turn on**, under the certificate, has NeroNet look in those lists for a certificate for your names that it did not
ask for, and alert you ([ADR 0070](../adr/0070-look-in-the-certificate-lists.md)). It is off until you want it, because it asks Cert
Spotter, an outside service, which then sees the ending of your names and the address of your server. If you got that certificate
yourself, press **I recognize these**. If not, somebody can write in your domain: change the password there first.

When the program speaks https itself, NeroNet knows it by its key. The card shows the key once, and the page opens after
you accept it. If the key changes, the page closes until you have looked, and
you get an alert if you switched alerts on. The card also says when the program does not answer.

Whoever controls the server also controls where the names lead, among the things the device offers. If you use the signed
list of devices, the pages are on it: sign it again after you add, change or remove one. Until then the card says that the
signature is missing.

A program that asks nobody for a password on its own computer may let in everybody you chose, because its visits come
from there. Pages cannot change each other, but a script in one can still set a cookie for the whole domain: keep a page
you do not trust under another domain.

#### A link for somebody who installs nothing

An aunt wants to see the photos of the party and installs nothing. A **link** opens one [page with https](#web-pages-over-https)
in any browser, until the time you choose ([ADR 0092](../adr/0092-a-link-for-somebody-who-installs-nothing.md)). **It is off
until you choose the entrance.** No port is opened at home: visitors come in at a rented server, which passes the data on and
cannot read it.

**What it takes.**

- A device with pages with https and the certificate that NeroNet gets by itself, with **Get certificate**. With a
  certificate of your own there are no links.
- In your domain, no CAA record that lets others get a certificate: they could read what passes. NeroNet looks once a day while a
  link runs, and while there is one no link opens. The same holds when the name servers of the domain do not answer for three days.
- A rented server with an address on the Internet, with TCP port 443 free and open. It is a node of the network. It cannot be the
  computer with the pages, the one with the console or the one that phones go through.
- On that server, `neronet-entrance`: it comes with the package `neronet-gateway`, installed and off. The package's guide, at the
  part [about links](../../packaging/gateway/README.md#links-for-somebody-who-installs-nothing-optional-off-by-default), says
  how to turn it on.
- The device with the pages and the entrance updated to this version.

**How.** An owner or an administrator does it.

1. Under **Access > Services**, in the card **Link gateway**, press **Select device** and confirm with your password.
   While it is the entrance, that server does not reach the other devices and nobody reaches it with NeroNet: manage it another
   way.
2. In the service of the page press **Create link**, choose until when (15 minutes to 30 days) and confirm with your password.
   **The link is shown only once.** Send it, or let them scan the code.
3. The first time for that page, add the record shown to your domain. Until it is there, the link does not open. The name becomes
   visible to everybody on the Internet, and the record stays afterwards, until you remove it.

**Whoever gets it** opens it in the browser and sees that page. No app and no NeroNet account are needed; if the program asks for
its own sign-in, it asks them too. A link opens on **3 browsers** at most.

**What the entrance sees, and what not.** It sees which name is asked for, from which address, when, and how much passes. It sees
neither the content nor the link: the encryption ends at home. Whoever runs that server sees the same.

**How it ends.** At its time. **Revoke**, or **Remove** once somebody used it, closes it at once, also for whoever is looking. It also ends when you switch the page
off, delete it or point it at another program, when whoever made it does not run the network any more, when you change the
entrance or choose "None (links off)", and when a backup is restored.
The device that was the entrance is blocked then, until you unblock it under **Devices**.

**While the server is off**, links hold until their end, which the device with the pages knows, but you cannot take them back.
To close at once, stop `neronet-gateway-entrance` on the rented server.

**The risks, in plain words.**

- **Whoever has the link is in.** They can pass it on, and it opens everything that the page shows without a sign-in. Do not give a
  link to a page that takes whoever arrives for somebody of the home.
- Files, the console, the shared sign-in and pages that manage computers, the home, the network or accounts have no links. NeroNet knows them by kind,
  name and port: that stops a mistake, but it does not know what each page does. Open it and look first.
- **To the program every visitor has the same address.** If one of them types wrong passwords and the program blocks that address, it blocks
  all the others who come with a link too.
- The hours of an access do not hold for links: a link has only its end.
- At most 20 links at a time, 5 for one page.
- With the [signed device list](#a-device-list-the-server-cannot-change) there are no links.
- It has not been tried with a real iPhone or Android phone yet.

#### Printers and cameras at home

They cannot run NeroNet, but a device beside them can open them, one at a time.

1. Open the guide of your NeroNet server and press **Turn on** under "Printers and cameras
   at home". It is off until you do. On any other node, set `SOVEREIGN_LAN_NETWORKS`, for
   example to `192.168.7.0/24`.
2. In the router, give the printer or the camera a fixed address.
3. In **Access > Services** add a service, choose the device, then "Elsewhere on its local network
   network", and write that address.

Only that one thing is opened, only for the people you choose. Change the password a camera
came with first: whoever you let in reaches its sign-in page.

A printer that works with AirPrint appears by itself in the list of whoever may use it, under the
name of its service, within two minutes of when it is added and on. It has to be on port 631, and the
device that leads to it has to be the gateway of the phone. Otherwise add it once by the address that
**My devices** shows. This has not been tried with a real iPhone and a real printer yet.

**The same name at home and away.** This is for anything in the home network: files, photos, web pages, desktops.

1. In your DNS, make a name that leads to the address it has at home, for example `files.example.org` to `192.168.7.62`.
   Each service can have its own.
2. Change the service and tick "Same address at home and away". It is off until you do.

At home, with the VPN off, the name leads straight there. Away, with the VPN on, NeroNet leads the same name to the
service. Nothing changes on the devices with the WireGuard app, also when you add a service. Several services on one machine
can have one name, each with its own port. Only the people on the list of each get in.

- On iPhone, iPad and Mac the VPN goes off by itself at home and comes on elsewhere: open the portal on the device, add it,
  write the name of the Wi-Fi at home and install the profile. If the connection is there already, switch on-demand
  activation on in the app for mobile data and for Wi-Fi, except the one at home. The device knows that one only by its
  name, though. On a stranger's Wi-Fi with the same name, or with the VPN off away from home, it may offer its sign-in to
  whoever has that address there: use long passwords that you use nowhere else.
- Windows sometimes asks the Wi-Fi it is in for the name, and a browser can have a DNS of its own. If the name does not open
  away from home, add the home address to the allowed IPs (`AllowedIPs`) in the WireGuard app once, for example
  `192.168.7.62/32`. The address with the numbers then works too.
- A computer that uses the NeroNet program in place of WireGuard opens the service by its NeroNet name.
- Of two homes with the same address and port, one can use it.
- Put a password on every program that you open this way, web pages too.
- In your DNS, give the name a short time to live, 60 seconds for example, so that a phone that has just left home does not
  hold on to the address there.
- If you use the signed list of devices, sign it again after you tick the box or change the address or the device.

**A computer that goes to sleep.** Change its service and tick "Wake when opened". From then on, whoever may
open it wakes it by opening it. It is off until you tick the box.

1. On the computer, allow Wake-on-LAN: in the BIOS or UEFI settings, and in Windows on the network card, under Power
   Management. Connect it by cable: over Wi-Fi most computers do not wake.
2. Leave it on for a few minutes, so that the device beside it can see its network card. The card's address stays on that device.
3. Let it sleep, and open the service from outside. It can take a minute. If the app gives up first, try again.

- The device beside it has to stay on, run on Linux and be in the same network: not behind a second router, and not in a
  container with a network of its own. The guide of your NeroNet server sees to that when you switch the home network on. On a server whose containers
  you start yourself, add [docker-compose.gateway-wake.yml](../../docker-compose.gateway-wake.yml) to the files.
- Anything that opens the service by itself, such as a photo backup, wakes the computer too.
- A page opened over https does not wake it. Opened at its address and port, it does.

#### The whole network at home

For each device you choose: only the device, or everything in the network it is in as well.
Five homes with the same addresses can be open at once.

1. Let the device agree. For your NeroNet server, press **Turn on** under "The whole network
   at home" in its guide. For another Linux server, tick the box when you add it under
   **Devices**. For one that is there already, start it again with `SOVEREIGN_LAN_NETWORKS=auto`
   and `SOVEREIGN_LAN_WHOLE=true`. Update the server first.
2. In **Access > Services**, under "Local networks", press **Share whole network**,
   give the place a name and choose who may use it and until when.
3. The card shows the addresses: `192.168.7.60` at home is, for example, `100.112.7.60` from
   outside. A phone with the WireGuard app needs no new code. A thing can also have a name.

The people you choose reach everything there, also what has no password. The device that opens
the network stays closed itself. A second device in the same place can stand by: open its
network too, and answer "At the same site as …". Choose only devices that never leave the place: in
another house the same addresses belong to somebody else. A stand-by takes over only while it
reaches the Internet from the same address as the first one; the card says when it would not. If
the router got a new address while the first one was off, nobody takes over until it is back. An
address you set by hand (`SOVEREIGN_PUBLIC_ENDPOINT`) is believed: do not give the same one to
devices in two places.

To close a home with a rule, name its range, `100.112.7.0/24` for example. A rule for the device
that opens it closes the home as well only when it closes everything on that device; one port of
the device is about the device alone.

If you use the signed list of devices, sign it again after you open a home. A ping is answered when
the thing itself answers, and a rule that closes everything closes it too. Lists that fill by
themselves, such as AirPrint, stay empty. To close it, take a person off the list, remove the
card, or switch it off on the machine; open connections end at once.

A node in a container sees only the container's addresses. Name those of the computer around it
in `SOVEREIGN_LAN_OWN`, separated by commas, or its own programs can be opened too. Those that may be opened one by one go in
`SOVEREIGN_LAN_OWN_PROGRAMS`, such as `192.168.7.10:2283`; one that is open today and not named there closes. Name only
that one computer: the address of another machine of the home, such as a NAS, closes the services of that machine. Then
write the network itself, at its real size: with a `/16` in place of a `/24` the node does not know
the home's broadcast address and does not refuse it. The gateway of the server does not accept `auto`. The guide of the
server does all that for you.

### Temporary access for a visitor

A visitor wants to print, or to look at the photos of a party for a week. With **temporary access** (a "pass" below) they need no account
([ADR 0090](../adr/0090-a-pass-for-a-visitor.md)). An owner or an administrator makes it.

1. Under **Devices** press **Create temporary access**. Write a name, tick 1 to 20 services and choose the **Duration**: from 3 hours to a week, or
   another date, from 15 minutes to 30 days.
2. Press **Create**. **The code is shown only once.**
3. The visitor installs the free app "WireGuard", presses +, chooses the entry for a QR code and points the camera at the first
   code.
4. They switch the connection on and open the service: its address is below and, for web pages, a second code.

**What it reaches.** Only the chosen services, also in an open network. Nothing reaches the visitor's phone. A rule that blocks
always wins: if one closes a chosen service, the pass is not made. A whole home network and the screen of a computer cannot be
given.

The visitor opens services by address, not by name: the pass does not change the DNS of their phone. The padlock of
[pages with https](#web-pages-over-https) belongs to the names, so they do not get it.

**How it ends.** At its time, by itself. Before that, open the pass under **Devices** and use **Change expiration** or **Revoke**, which reads **Remove** once the visitor came in.
It also ends when whoever made it does not run the network any more, and restoring a backup ends all passes. Nothing else about
it changes: for other services, take it back and make a new one.

**While the server is off** the pass still ends: the gateway of the phones knows the end. So the computer that phones go through
has to be updated to this version, or the console does not make the pass. Making, taking back or changing a pass needs the
server.

To know:

- Whoever has the code, or the profile, has the pass. It can be passed on.
- At most 20 passes at a time.
- With the [signed device list](#a-device-list-the-server-cannot-change) there are no passes.
- It has not been tried with a real iPhone or Android phone yet.

### Honeypots

**Security > Honeypots** puts a fake door on a device: a shared folder, a remote desktop, a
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

### Ads, trackers and dangerous sites

**Settings > DNS filtering** lets a gateway refuse the addresses that serve ads, follow people or cheat
them. It works for every app on a phone or computer that uses the WireGuard app, while it is connected, and for whoever
reaches the Internet through a device of the network. Nothing changes on the devices. It is off until you choose, for each
gateway or exit:

- **NeroNet blocklists.** Choose what: ads and trackers, the stricter kind, dangerous sites. The server fetches the
  lists once a day, and the devices get them from the server. If a site does not open, write its name under "Allowed domains":
  if it is on a list, it opens again within a few minutes. If a page opens but works badly, the name on the list is another
  one that it uses: untick "Strict protection", or choose "No filtering" for a moment to see whether it is the filter.
- **Custom DNS server**, such as AdGuard Home or Pi-hole. Write its address, for example `192.168.7.5`, or
  `192.168.7.5:5353` if it is not on the usual port. The device must be in the same home network. Your filter then decides
  alone, and NeroNet's lists are not used. It sees all these devices as one, the gateway. If it is off, everything passes
  until it is back, and the page says so. **Take the gateway out of its limit of questions**, because it asks for many
  people at once: in AdGuard Home write its address under "Rate-limiting allowlist" in the DNS settings; in Pi-hole set
  `dns.rateLimit.count` and `dns.rateLimit.interval` to 0. Over the limit names pass unfiltered.

The names of your services keep working with either, also a name of your own that opens something at home from outside.

NeroNet does not write down what is asked for. Your own filter may: look at its settings. People whose devices use it
read on **My devices** that whoever runs it can see the names of the sites they open.

It does not reach a device with the VPN off, NeroNet's own apps while they use no exit, a browser with a secure DNS that
somebody chose by hand, or iCloud Private Relay. If a device goes out through an exit, what you chose for that exit counts.

### Names that only your home knows (split DNS)

If your home has a DNS server with names of its own, such as `nas.home.example.com`, **Settings > Split DNS** lets phones and
computers with the WireGuard app use them away from home. Every other name goes where it went before, so your DNS server does not
see what people look for on the Internet.

1. Open **Settings > Split DNS** and find your gateway.
2. Under **Domains** write the endings of your names, one per line, for example `home.example.com` or `internal`.
3. Under **DNS server address** write its address in your home network, for example `192.168.7.5`.
4. Choose **Save**. After a few seconds the page says whether the DNS server answers.

A device gets only the names of what it may open: first make a [service](#services) for the thing and tick "Use the same name
away from home too". A name that somebody may not open does not exist for them, and lists of names are never given out.

If the DNS server is off, these names do not open, and no other server is asked for them. All other names go on working.

If you chose **Custom DNS server** under **DNS filtering** only for these names, you can now set that to "No filtering" or to the
NeroNet blocklists.

### Alerts on your phone or computer

**Alerts > Notification channels** tells you, also while the console is closed,
that somebody used a decoy, that a device or a request for access waits for you, or that a
gateway, an exit, a device that opens another network or the computer with NeroFS has not answered
for 10 minutes. Problems of NeroFS ring too: a disk that is full or gives errors, a backup that is late. Whoever runs
the platform hears when little room is left on the disk of the server itself: when that is full nobody
can sign in and no device can join. The **Overview** then says what to do. When the server
was off for more than 5 minutes, they get one message once it is back: from when to when, and whether everything returned. It
also tells you that somebody else became an owner or administrator or was given a new password, and
that somebody else changed yours. Whoever runs the platform hears of new owners and administrators
in every organisation. These come at most every ten minutes, with the number of people. A
laptop that is switched off raises none. Turn it on in each browser where you want to be told.

The page **Alerts**, after the overview, lists what waits now, since when, each with a button that leads to where it is
dealt with, and what ended in the last 7 days.

While nobody has alerts turned on, the **Overview** says so. Nothing is lost: what is still wrong is told to the
first browser that turns them on, and an alert that reached nobody is tried again every hour.

- On an iPhone or iPad first put the console on the Home Screen (Share, Add to Home Screen)
  and open it from there. Apple allows alerts only that way.
- The console must be open over HTTPS with a certificate the browser trusts, and the server
  must be able to reach the Internet.
- An alert never contains a name or an address. It travels encrypted through the maker of the
  browser (Apple, Google, Mozilla or Microsoft), who sees your server's address and when
  something was sent.
- Signing out turns them off in that browser. "Send test notification" shows whether they arrive.
- A phone you lost keeps getting them until you turn it off under **Other browsers**.
- If you are no longer an administrator nothing arrives, and you find your browsers under
  **Privacy**, to turn them off.

The same alerts can come to **Telegram**, with a bot that belongs to you alone ([ADR 0086](../adr/0086-alerts-on-telegram.md)). It is off until
whoever runs the platform makes a bot with @BotFather and pastes its token under **Alerts > Notification channels**. Then every
administrator links their own chat there: open the bot with the code, tap Start, and confirm in NeroNet that the account is
yours.

- Telegram can read these alerts and see when they come; in the browser it cannot be read on the way. They carry no names and no addresses.
- Whoever has the token can write as your bot. If it got out, write `/token` to @BotFather and connect the new one: the
  chats stay linked.
- The bot never asks for a password. It answers commands only after you allowed them (below).
- Another program may use the same bot to send. It must not read what is written to it at the moment you link a chat.

A server without power cannot tell you. **Alerts > Notification channels** lets one of your devices do it that
is on in another place, for example a gateway on a small rented server ([ADR 0085](../adr/0085-told-from-outside.md)). It is off
until whoever runs the platform chooses the device, with their password. After 5 minutes without an answer the alert comes, and
when the server is back it says from when to when it was away. Try it after you chose it. A device in the same house is of no use:
it goes off together with the server. One that seems to be in the server's own network carries a warning. An update announces itself and raises no alert. Before you stop the server by hand for longer,
run `node scripts/planned-stop.js` in the container of the backend: it is quiet for 30 minutes.

This alert can come to Telegram as well ([ADR 0087](../adr/0087-telegram-from-outside.md)). It takes a second bot,
not the one of the server: that device has to hold its token. Press **Set up** beside that bot ([ADR 0100](../adr/0100-the-bots-in-one-place.md)).
If your own chat is linked with the first bot, NeroNet makes the second from it: confirm in Telegram, then here. For that the first bot
needs **Bot Management Mode**, once, in the settings that @BotFather opens for it. With **Enter token** you make it by hand. Then link your chat and
try it. **Double alert** has the second bot say too that there is an alert, without saying which. If the device is stolen, sold or no longer
yours, write `/revoke` to @BotFather and choose that bot, and the old token is worth nothing.

**Other programs.** On the same page, **Add bot** gives a name under which your programs write through the server's bot, in a
topic of their own ([ADR 0102](../adr/0102-bots-for-other-programs.md)). For topics, turn them on for that bot in @BotFather; without them the messages stand in the chat with that
name first. Then create an API key with **Send notifications** and put it into the program. Other owners and administrators
press **Connect chat** to receive them too. **Create separate bot** makes a bot of its own instead, with a chat of its own. Web addresses
in the messages are left out unless you allow them under **Edit**. Telegram can read what the programs send. Removing a bot
ends its keys; the page says how many first.

**A bot you have already.** Some programs can only send with a token of Telegram. Add a name as above, choose **Connect existing bot** in its menu
and enter the username of that bot. Turn on **Bot-to-Bot Communication Mode** for both bots in @BotFather, let your bot send the code that you see to
the server's bot, and confirm. Then set the program to write to `@username_of_the_server_bot` in place of your chat. Its messages come to the same place as those with an API key, and its
token never leaves the program ([ADR 0103](../adr/0103-commands-and-other-bots-through-the-first-one.md)).

**Commands.** Once your chat is linked, choose **Commands** in the menu of the server's bot, tick what you want and for how long, and confirm with your
password. In Telegram `/status`, `/devices` and `/alerts` show how the network is, `/wake` wakes a computer you ticked and asks first, `/help` lists what you
may do. `/disable` ends the commands of everybody at once; every person linked with the bot can send it. Nobody has commands until they allow them for
themselves, and nothing can be changed in NeroNet from Telegram.

- Whoever uses your Telegram account can send them. Turn on two-step verification in Telegram.
- Let no other bot manage this one: it could fetch the token.
- If another program reads the same bot, the commands end after two minutes and you are told. A trial copy of this server is such a program, too: give it no way to `api.telegram.org`.
- After a backup is restored, commands and connected bots have to be allowed again.

Somebody whose password another person chose, for a new account or later, sees a note on every page
after signing in, and chooses their own there. Until then two people know that password. Owners and
administrators can change their own at any time on **My account > Local sign-in**, under their name at the top. The other
sessions of the account end.

### How the NeroFS storage is

If NeroFS runs on a device and the two are linked, the **Overview** shows how it is: all is well,
what is wrong and what to do, or that NeroFS does not answer. Real problems also come as alerts,
notes do not. An alert never says the name of a file.

The link is off until whoever runs that computer turns it on. With the package `neronet-gateway` it is one command,
`sudo neronet-nerofs on`. Otherwise it is turned on on both sides: the node with `-storage-socket`, NeroFS with `nerofs alerts neronet on`
([What is wrong with the storage](../STORAGE_ALERTS.md)). It takes a NeroFS
of 23 December 2026 or later.

Works with: every change of NeroNet is tried together with the NeroFS of 26 December 2026 (`365f5da`): shared folders,
file spaces and these alerts.

### When a device is not connected

Its page says why in words and what to try: it never reported to the console, it stopped
reporting, it is blocked, or its gateway does not answer. The Android app says whether the
console did not answer, refused the phone or does not let it into the network, or whether
no other device answered; on a computer `neronet-appctl status` says the same.

## Privacy

**Security, Privacy** lists what the server keeps about people and devices and until when.
Everybody who can sign in can read it, from the account menu too. The super-admin sets two
things there:

- **Retention**: 30 days, 90 days, 1 year or no end. A new server starts with
  90 days. A server that already had a log when it was updated keeps it for good until you
  choose. A shorter term deletes at once and cannot be undone. The integrity check still
  covers what is left.
- **Whether network addresses are written.** Without them the log says who signed in and not
  from where. The addresses of the open sessions are forgotten at once; those already in the
  log go when its entries reach their term.

Entries that concern a hidden segment are shown only to whoever has it open: the page says so to everybody, always. Entries
about hidden passwords and the erasures they start are shown only to the person they are about, with their hidden segments open, and
only since they have the unlock password of today. No session is given the numbers and fingerprints of the chain or the count of the entries, and an export from the
console says that it is not complete. The entries themselves and their check do not change.

The copies sent to a SIEM leave out what is about hidden things, every entry about hidden passwords, and the numbers and
fingerprints of the chain. Adding, changing or removing a destination asks for your own password (`password` in the request) and
leaves a line in the log, of a web address with the host only.

The complete log, with numbers, fingerprints and the hidden segments, is written on the server, one entry a line as JSON. The
check of the chain is printed beside it:

```
docker compose exec -T backend node scripts/export-log.js > neronet-log.jsonl
```

`--organization <id>`, `--since <date>` and `--until <date>` (for example `2026-12-31`, in UTC) take a part of it. Whoever gets
the file can read all of it: keep it where only you can. If the command ends with an error, the file is not complete.

Nothing is deleted while an organisation has a legal hold, or when the old part of the log was
altered: check it on the Audit log page first. Backups, downloaded logs and the copies sent to a SIEM
are not touched.

**History**, on the map, shows owners, administrators, network administrators and auditors when each device was connected, minute by
minute, for the last 7 days. In a family that tells when somebody was awake or at home. Everybody reads this on their Privacy page.
If nobody should see it, turn **Connection history** off there: it goes away for everybody, you included. Turned on again, it shows only
what comes after. The samples behind the charts are kept for 7 days either way.

**Past alerts** are kept for 7 days: what it was, when it began and when it was over, without a name. Only those who are told of an alert
can look back at it, and nothing is said of a device in a hidden segment. With **History** turned off, nobody can look back at when a device did not answer
([ADR 0095](../adr/0095-alerts-that-are-over.md)).

The web server's own log has no visitor addresses, and every service keeps about 30 MB of
logs. nginx still writes the address of a client that causes an error.

## Transports

The overlay is WireGuard (wireguard-go, userspace by default). The pre-shared key of
each pair rotates every two minutes; that rotation is classical cryptography. The handshake
between two nodes combines X25519 with post-quantum ML-KEM-768 when both can. **Settings >
Post-quantum encryption** names the devices that cannot yet, and one switch there leaves them out until they are
updated. Phones that go through such a gateway lose the other devices with it. Over the API `require_hybrid: true` is
refused with 409 and the list, until the `seen` of that answer comes with it as `leave_out`: a device that came since is
asked about again. To hold a node to it whatever the console says, set `SOVEREIGN_POST_QUANTUM=required` on it: it then refuses tunnels
without it, and a console or relay whose TLS cannot do the same (the console's own nginx can). Update
the console before the nodes, or restart them after it. With `required` a gateway also refuses
stock WireGuard devices, whose handshake is classical with a pre-shared key: to serve them set
`SOVEREIGN_POST_QUANTUM_PROFILES=true` on the gateway only, or have the node check your signed
device list. With more than one gateway use the signed list: two gateways that both have the setting would
still make a classical tunnel with each other if a dishonest console called one of them a stock device. Both can go in `.env` for the compose stack. The apps have no such setting: they
use the hybrid handshake with every node that can. If you put your own reverse proxy in front of the
console, it needs OpenSSL 3.5 or another TLS library with X25519MLKEM768 for that link to be
hybrid too.
Two nodes connect directly over UDP when they can, also behind home routers, and through a
DERP relay otherwise; a pair on the relay moves to a direct path as soon as one works. For
this a relay answers STUN on UDP at the same port number as its HTTPS address, so open that
port for UDP as well as TCP. See [ADR 0051](../adr/0051-direct-paths-and-relay-limits.md)
for the relay's limits and how to change them.

Nodes speak WireGuard among themselves. A phone or computer that uses a store app can connect to
the gateway in four ways, chosen when the device is added and allowed in Settings:

| Way | When it helps |
|---|---|
| WireGuard | Normal networks. The default |
| WireGuard inside HTTPS, TCP 443 | Offices, hotels and schools that let only web traffic out |
| AmneziaWG | Networks that recognise and block VPNs. The AmneziaWG app must be up to date |
| VLESS + REALITY | Heavily censored networks. Off until you set `NERONET_REALITY_DEST` |

Each needs its own port on the gateway. OpenVPN, IKEv2 and Hysteria2 are left out on purpose:
[ADR 0063](../adr/0063-which-vpn-protocols.md) says why, and how to choose a fallback site that
keeps VLESS hybrid post-quantum.

## Availability and backups

The standard stack is one instance of each service. `docker/docker-compose.ha.yml`
describes a three-node Patroni cluster with HAProxy and two control plane instances;
it has not been exercised as a cluster, and Valkey in it is a single instance.
Periodic jobs run on the elected leader only.

The optional restic service takes encrypted backups every six hours and copies them
to a configured secondary repository. See [backup and restore](backup-restore.md)
for verification, recovery secrets, retention and the destructive test drill.
