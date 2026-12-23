# Use a computer from the browser

Shares the screen of a Linux computer with people you name, over NeroNet. They need a browser and a device on the
network, nothing else. Why it is built this way: [ADR 0057](../adr/0057-remote-desktop.md).

It works on Linux, with X11 and with Wayland. Windows and macOS are not covered yet.

## Share a screen

1. In the console, open Services and add one: "Remote desktop", on that computer. Choose who may use it.
2. On that computer, open "Share this screen" from the menu. A window says who may ask. Leave it open.
3. They open it with "Open" under their services, on any of their devices, and somebody at the shared computer says yes.

Closing the window ends the sharing. Taking somebody off the service ends their visit within seconds. The service also
closes port 7610 of that computer to everybody who is not on it, so no access rule is needed. Giving it to a device
instead of a person does not work: the question has to say who is asking.

## Install it

"Share this screen" is the package `neronet-desk`. No release has it yet: build it with
`scripts/dev/build-neronet-desk-deb.sh 0.0.1` and install it with `sudo apt install ./dist/desk-deb/neronet-desk_0.0.1_amd64.deb`,
which brings the screen servers for X11 and Sway too. The computer has to be in the network already:

- **With NeroNet's app for Linux** (`neronet-app`, whole-computer mode) nothing else is needed.
- **With a node of its own** (`sovereign-node`), the node has to tell your account who is calling. Create a group
  (`sudo groupadd neronet-desk`), put yourself in it (`sudo usermod -aG neronet-desk "$USER"`, then sign in again), and
  start the node with `-whois-socket /run/neronet/whois.sock -whois-group neronet-desk`. Whoever is in that group can see
  which devices and accounts the network has.

**GNOME and KDE on Wayland** need TigerVNC 1.16 or newer, which some distributions pack as `tigervnc-wayland-server` and
Ubuntu 26.04 does not have yet. The desktop asks which screen to share the first time somebody comes in. We have tried it
on Sway only, not on GNOME or KDE: please say how it goes. On X11 every desktop works.

## Without the console

`neronet-desk` also takes the people as flags, besides those of the console. `-ask 'usr-1234=Anna'` names somebody who
comes in after a yes at the screen; `-owner 'usr-1=Me'` somebody who comes in without it, for your own computer when
nobody is there. The first visit from each of an owner's devices still needs a yes at the screen, so make it while you
are there; "Watch only" does not count for the next time. The numbers are the account ids of the console. The console
cannot name such an owner, and a device it gives to the owner's account has to be allowed once like any other: whoever
controls the console could otherwise look at your screen without a question. The devices are remembered in
`~/.local/state/neronet-desk/owner-devices.json`; delete it to be asked again, at once. A device
whose key was changed counts as new. So with automatic key rotation the question comes back after each rotation, and with
nobody at the screen the owner cannot get in: do not rely on `-owner` from far away for a device whose key rotates. If your network has access rules and no service for this screen,
allow port 7610 of this computer for the devices that should reach it.

With `-screen` it uses a screen server that is already there and shows no window of its own:
`-screen "$XDG_RUNTIME_DIR/screen.sock"` for a socket, or `-screen 127.0.0.1:5900` with `-password-file`. It has to be on
the same computer; anything else is refused. Prefer the socket: a port can be reached by every account of the computer.
With a password file, a server that does not ask for the password is refused.

## What to know

- The device has to belong to a person: signed in with NeroNet's app, or assigned in the console. Others get nothing.
- One visitor at a time. Without an answer within a minute, and with Enter or Escape, the answer is no. After a question
  without a yes, that person waits a minute before the next one, then two, four, up to an hour. To stop the questions
  altogether, take that person off the service, or close the window.
- The visit is closed when the node cannot tell for sure that the visitor still has access, for example when the console
  has been away for about 45 seconds.
- "Watch only" is enforced on the shared computer, and `-watch-only` makes it so for everybody.
- The clipboard is not shared, in either direction, and neither are files and sound.
- `-owner` gives up the question, and the window that ends a visit: an owner's visit is only announced in passing. Whoever holds that person's unlocked phone holds the computer. Name owners sparingly.
- The browser says "not secure" because the page is http. The traffic is encrypted by NeroNet. A phone that joined with a
  WireGuard app goes through your gateway, which could see the picture; one with NeroNet's app does not.
- Each visit leaves a line on standard output: who, which device, when, how it ended.
- The page does not open at all? The window on the shared computer has to be open, the console has to say whose device it
  is, and the person has to be on the service.

## Test it

`scripts/dev/test-desk.py` does all of this on a disposable machine, with a real mesh, a real screen and a real browser.
