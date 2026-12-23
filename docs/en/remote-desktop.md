# Use a computer from the browser

Shares the screen of a Linux computer with people you name, over NeroNet. They need a browser and a device on the
network, nothing else. Why it is built this way: [ADR 0057](../adr/0057-remote-desktop.md).

This is the first step, for people who are at home with a terminal: a guided set-up comes later. It works with X11 and
with Wayland. Windows and macOS are not covered yet.

## Set it up

On the computer to be shared, which already runs a NeroNet node:

1. Install the screen server and the program that asks: `sudo apt install x11vnc zenity`.
2. Let the node tell your account who is calling. Create a group (`sudo groupadd neronet-desk`), put yourself in it
   (`sudo usermod -aG neronet-desk "$USER"`, then sign in again), and start the node with
   `-whois-socket /run/neronet/whois.sock -whois-group neronet-desk`. Whoever is in that group can see which devices and
   accounts the network has.
3. Build the program: `go build ./cmd/neronet-desk`.
4. In your desktop session, not as root, start both:

   ```sh
   x11vnc -unixsock "$XDG_RUNTIME_DIR/screen.sock" -rfbport 0 -nopw -forever -shared &
   ./neronet-desk -screen "$XDG_RUNTIME_DIR/screen.sock" -ask 'usr-1234=Anna' -owner 'usr-1=Me'
   ```

   The first command offers the screen on a socket in a directory only your account can enter, and opens no port.
   The numbers are the account ids of the console. `-ask` names somebody who comes in after a yes at the screen;
   `-owner` somebody who comes in without it, for your own computer when nobody is there.

On Wayland another program takes the place of `x11vnc`. `echo $XDG_SESSION_TYPE` says which of the two you have.

- **Sway and other desktops built on wlroots:** `sudo apt install wayvnc zenity`, then
  `rm -f "$XDG_RUNTIME_DIR/screen.sock"; wayvnc -u "$XDG_RUNTIME_DIR/screen.sock" &`.
  Without the first part a socket left from last time keeps it from starting.
- **GNOME and KDE:** TigerVNC 1.16 or newer, which some distributions pack as `tigervnc-wayland-server` and Ubuntu 26.04
  does not have yet. Then `w0vncserver -rfbport -1 -rfbunixpath "$XDG_RUNTIME_DIR/screen.sock" -SecurityTypes None &`.
  The desktop asks which screen to share the first time somebody comes in. We have tried `w0vncserver` on Sway only, not
  on GNOME or KDE: please say how it goes.

It prints the address. Open it on the other device. If your network has access rules, allow port 7610 of this computer
for the devices that should reach it.

## What to know

- The device has to belong to a person: signed in with NeroNet's app, or assigned in the console. Others get nothing.
- One visitor at a time. Without an answer within a minute, and with Enter or Escape, the answer is no. After a question
  without a yes, that person waits a minute before the next one, then two, four, up to an hour. To stop the questions
  altogether, stop `neronet-desk` or start it without that person.
- The visit is closed when the node cannot tell for sure that the visitor still has access, for example when the console
  has been away for about 45 seconds.
- "Watch only" is enforced on the shared computer, and `-watch-only` makes it so for everybody.
- The clipboard is not shared, in either direction, and neither are files and sound.
- `-owner` gives up the question, and the window that ends a visit: an owner's visit is only announced in passing. Whoever holds that person's unlocked phone holds the computer. Name owners sparingly.
- The browser says "not secure" because the page is http. The traffic is encrypted by NeroNet. A phone that joined with a
  WireGuard app goes through your gateway, which could see the picture; one with NeroNet's app does not.
- Each visit leaves a line on standard output: who, which device, when, how it ended.
- The page does not open at all? Either the console does not say whose device it is, or the access rules close port 7610.
- Another screen server works too: `-screen 127.0.0.1:5900` with `-password-file`. It has to be on the same computer;
  anything else is refused. Prefer the socket: a port can be reached by every account of the computer. With a password
  file, a server that does not ask for the password is refused.

## Test it

`scripts/dev/test-desk.py` does all of this on a disposable machine, with a real mesh, a real screen and a real browser.
