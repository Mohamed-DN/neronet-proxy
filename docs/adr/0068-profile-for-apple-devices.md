# ADR 0068: A profile for iPhone and Mac that says when to connect

- Status: Accepted; built from Apple's and WireGuard's documents and source, not yet tried on a real device
- Date: 2026-12-24

## Context

With one name at home and away ([ADR 0067](0067-home-address-from-outside.md)) the VPN can be off at home and has to be on
everywhere else. The WireGuard app can do that ("On-Demand Activation"), but neither a QR code nor a `.conf` can say so,
and the person has to find four switches in the app.

## Decision

1. **On an iPhone, an iPad or a Mac the portal gives an Apple configuration profile** (`.mobileconfig`) in place of the
   `.conf`. Settings installs it, and the tunnel is in the stock WireGuard app, as
   [WireGuard describes](https://git.zx2c4.com/wireguard-apple/tree/MOBILECONFIG.md).
2. **It carries the rules.** Off on the Wi-Fi networks that the person names, on with every other network. Without a name
   it is always on. The rules are the three that the app itself writes for "except these networks", so its screen shows
   them and can change them.
3. **It is made in the browser,** like the `.conf`, because it holds the private key. The server learns neither the key nor
   the names of the Wi-Fi, and keeps no copy.
4. **It is not signed,** and the device says so. A signature would have to be made where a certificate is, which is the
   server. The page says before the person sees it that this is normal, and to install only what was just downloaded there.
5. **An iPhone needs the page on the iPhone itself.** A QR code cannot hold the profile. From another device the QR code
   stays, with the way by hand and a hint to open the page on the phone.
6. **The ordinary `.conf` stays** under "Trouble connecting?". AmneziaWG keeps its own way: its app was not looked at.

## Consequences

- iOS keeps a downloaded profile for 8 minutes. With Stolen Device Protection it can only be installed in a familiar place,
  or with the protection off for a moment ([Apple](https://support.apple.com/102400)). The page says both.
- Whether Safari hands a file made in the page straight to Settings, or saves it first, is not documented. The page has the
  way for both.
- The app moves the key from the profile to the keychain when it is opened for the first time, so the page asks for that.
- A device knows its Wi-Fi only by name. On a stranger's network with that name the VPN stays off, and
  everything that it would have carried goes over that network. The page says so beside the field.
- A tunnel that is in the app already cannot be changed from outside. It gets the rules by hand, or is made anew.
- A Mac on a cable at home connects, as with the app's own rules.
- Installing a profile for the same device again takes the place of the first. Removing it in Settings removes the tunnel.
