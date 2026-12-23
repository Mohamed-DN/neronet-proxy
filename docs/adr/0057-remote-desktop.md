# ADR 0057: A computer's screen in the browser, with nobody in the middle

- Status: Accepted
- Date: 2026-12-23

## Context

Using a computer at home from a phone or another computer is one of the first things people want from a private network.
[ADR 0010](0010-freeze-cloud-pc.md) froze the old Cloud PC code, which never showed a screen, and named Apache Guacamole
as the way to do it once the overlay existed. The overlay exists now. What was considered, from the projects' own
documentation and, for TailRemote, its source at `f35f252`:

| | Where the picture is decrypted | Who gets in | In the browser |
|---|---|---|---|
| Apache Guacamole | On a central gateway, which also parses RDP, VNC and SSH in C | Guacamole's own accounts or a sign-in server | Yes |
| TailRemote 2.4 (AGPL-3.0) | On the two ends | Every device the tailnet lets through, by design without a question at the screen; in its LAN mode, a code of six characters over http | Yes, fast hardware video |
| RustDesk | On the two ends | An id and a password | Not in the free server |
| Sunshine and Moonlight | On the two ends | A PIN at pairing | Only with another project |
| NetBird's own (0.84) | On the two ends | NetBird users, with a question at the screen | Only from its dashboard |

NeroNet already knows what the others have to ask for: which device is calling and whose it is ([WHOIS.md](../WHOIS.md)).

## Decision

`neronet-desk` is a small program of its own on the computer whose screen is shared. It opens one TCP port on the overlay
address and nowhere else, serves the page, and passes the screen on from a screen server (VNC) that listens on the same
computer only. The viewer needs a browser and a device on the network.

1. **No third computer.** The page and the picture come from the shared computer. The control plane never sees them.
2. **Four locks.** The access rules decide which devices reach the port. The node says whose device it is; a device
   without a person is refused. The person must be named on this computer. Then somebody at the screen says yes, to use
   the computer or only to watch it. Owners who are named as such on this computer come in
   without the question, from a device that had a yes here before. Enter, Escape and a
   minute without an answer all mean no, and so does hanging up. After a question without a yes the same person waits a
   minute, and twice as long each time, up to an hour. A yes in the first three seconds does not count: it was typed
   for another window. A yes is for now: a visitor who does not go on within ten seconds has lost it.
3. **What passes is checked here, not in the page.** Every message of the screen protocol is read in both directions, and
   only the known ones go on. So "watch only" holds for a viewer who changes the page, and the clipboard, which screen
   servers send without being asked, stays on the computer.
4. **It ends when the access ends.** The program follows the node's table, and closes the visit within about a second of
   the person or the device losing their place in it. It also closes it, within five seconds, when the node says that its
   table is stale or says nothing: nobody would hear then that the access was taken back. A window on the shared screen
   shows the visit of somebody who asked, and can end it. An owner's visit is only announced in passing: the computer is
   theirs, and may have nobody at it.
5. **Everybody else is turned away early.** Connections from devices without a person, and from the shared computer
   itself, are closed before anything is read. One device holds sixteen connections at most, and none that does nothing.
6. **A record without content.** Who, which device, when, how it ended. No picture, no keys. Repeated refusals
   are counted, not repeated. A visit never waits for the record to be written: a paused terminal must not keep it open.
7. **Its own process and account.** The node runs with the rights to change the network; the parser of a screen protocol
   does not belong in it.
8. **The console names who may ask, never who need not.** A service of the kind "desktop" on port 7610
   ([ADR 0053](0053-services.md)) is the list. The node of that computer, and no other, gets the names of these people
   and of their devices with its netmap, and passes them on with the table of point 2. So the person at the screen reads
   a name, and taking somebody off the list ends the visit. An access given to everybody counts for each account; one
   given to a device does not, because the question could not say who asks. Coming in without the question is set on the
   computer itself. That alone would not be enough: whose device is whose is the console's word too, so an administrator
   could give their own device to the owner's account. The first visit from each device of an owner therefore takes a
   yes, and the device's key is remembered on the computer; a new key is a new device. What is left: a control
   plane that is hostile as a whole says which key belongs to which address, and can lie about that too. Against it only
   the owner-signed device list helps, where it is in use ([ADR 0047](0047-signed-device-list.md)).
9. **One thing to open.** Without a screen server given to it, the program starts the one this desktop needs, on a
   socket only this account can enter and on no port, and keeps a window up that says who may ask. While the window is
   open the screen is shared, and closing it ends everything. NeroNet's app for Linux gives its owner the socket that
   says who is calling, so nothing has to be set up; that owner can see which devices and accounts reach the computer.

The viewer is [noVNC](https://github.com/novnc/noVNC) 1.7.0, unchanged, inside the program: nothing is loaded from
elsewhere. Guacamole is rejected because one machine would see every screen. Running TailRemote unchanged beside NeroNet
is possible and is the user's choice, but it has no notion of who the person is, and needs every UDP port open.
A screen capturer of our own is not started: it is a native program for each system, and new work on apps comes later.
TailRemote has the licence NeroNet has, so parts of it could be used then.

## Consequences

- Works today: Linux with X11, tested with TigerVNC and x11vnc, and Wayland, tested on Sway with wayvnc and with
  TigerVNC's `w0vncserver` 1.16.2. `scripts/dev/test-desk.py` runs it in CI through a real mesh with a real browser, there
  without `w0vncserver`, which Ubuntu does not have yet.
- GNOME and KDE on Wayland should work with `w0vncserver`, which asks them for the screen through the desktop portal. That
  way in has not been tried.
- Not yet: Windows and macOS, sound, files, the clipboard as a deliberate
  choice, several screens. The package is built by a script and is in no release, and the app for Linux still has to be
  signed in with a command.
- The picture is VNC: good for work and help, not for films and games.
- The page is plain http inside the overlay's encryption, so the browser says "not secure" and withholds some functions.
  HTTPS names for services will change that.
- A phone that joins with a store app reaches the mesh through a gateway. That gateway decrypts and encrypts again, so
  for those phones it could see the picture. A device with NeroNet's own app has no such middle.
- The caller is the device. Another program on that device can open the page too; the question at the screen is the lock
  against that, and an owner who comes in without it gives that lock up.
- Somebody in control can do what the person at the computer can, moving the window that shows the visit out of the way
  included.

## Next steps

1. Windows, with a VNC server that listens on the computer itself only (TightVNC is maintained and can do that) and
   asks for a password, because every account of that computer reaches a port there, and with a question and a visit
   window of our own in place of zenity.

   This replaces the first idea, RDP. What spoke for it was that GNOME and KDE on Wayland had nothing else; TigerVNC
   1.16 changed that. Against it: a connection to Windows Pro takes the session over and locks the screen in front of
   the person, so there is nobody to ask and nothing to watch together; and "watch only" and the clipboard would need a
   second filter, for a protocol many times larger than this one.
2. The package in the releases and in the installer.
3. Clipboard and files, each with its own yes.
4. Hardware video, when the measurements ask for it.
