# Releasing NeroNet

This page is for the owner of the project. People who use NeroNet need none of it: they never see a key or a command.

A pushed tag builds the files and leaves a draft release. The owner's own computer signs the list of those files and
publishes. The signing key is never given to GitHub, to the console or to a server, so none of them can make a
release that a client accepts.

## Once: make the release key

You need the program `neronet-sign`. Every release has it, ready to open. Before the first release, build it from the
folder of this repository (`go build ./cmd/neronet-sign`); that needs [Go](https://go.dev/dl/), which fetches the exact
version it wants by itself.

### Windows

1. Double-click `neronet-sign.exe`. Windows may say that it does not know the program, because it carries no certificate that
   Microsoft recognises: choose **More info**, then **Run anyway**. Do this only with a file whose checksum is the one in
   `SHA256SUMS`, or that you built yourself.
2. A page opens in the browser. Choose a passphrase and press **Create key**.
3. Press **Save backup**, put the file on a USB stick, and check it with **Verify backup**.
4. Press **Close neronet-sign** when you are done. Closing only the tab is enough too: the program ends half an hour later.

The key is in `%AppData%\NeroNet\signing`. On a work account Windows may copy that folder to the company's server; the key in
it stays encrypted.

### macOS (Terminal)

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign setup
```

The key is in `~/Library/Application Support/NeroNet/signing`.

### Linux (terminal)

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign setup
```

The key is in `~/.config/NeroNet/signing`.

### On all three

In a terminal the program asks for a passphrase and for the folder of a USB stick, puts a second copy of the key there and checks
that it opens. Keep the stick apart from the computer. A lost key cannot be recovered, and a new one has to reach
every client through an update that the old one cannot vouch for.

- `owner.key` is the private key, encrypted with the passphrase. It never leaves the computer and the stick.
- `owner-public.json` is public. Add it to the keys programs are built with, and commit the change:
  `neronet-sign trust -public <path of owner-public.json>`

The key is a pair, Ed25519 and ML-DSA-87 (FIPS 204), and a client accepts a release only when both signatures are
valid.

## Every release

1. Push the tag, for example `v4.1.0`. `.github/workflows/release.yml` stops if the programs would carry no release
   key, or a test key in a public version. Otherwise it builds everything, signs the container images with a certificate of
   that workflow run (cosign), records where every file was built and leaves a draft.
   The first time, open each new package on the repository's Packages page and make it public: GitHub makes new ones
   private, and `neronet-server` could not download them.
2. Sign and publish with one command (on Windows `.\neronet-sign.exe`), or run `neronet-sign menu` and choose 3. Packages
   built elsewhere are named at the end:

   ```sh
   neronet-sign publish -version v4.1.0 NeroNet-Setup.exe NeroNet.dmg
   ```

It needs [`gh`](https://cli.github.com), signed in. It checks that this repository's release workflow built each file
of the draft from that tag, that the tag is on `main`, and that the programs in it know your key. It signs the list, shows what it is about to
publish and asks for a yes. A version with a suffix, such as `v4.1.0-rc.1`, is published as a pre-release.

## A key for trying things out

`neronet-sign setup -test` makes a test key, `test.key` and `test-public.json`, beside the place of the real one. It cannot
pass for the real one:

- its name starts with `test-`, and the key file does not open under another name;
- it signs only versions with a suffix, such as `v4.1.0-test.1`, and clients refuse it on any other, even when they
  trust it;
- the release workflow stops a public version whose programs still trust a test key.

Before the first public release, take the test key out of [`pkg/release/roots.json`](../../pkg/release/roots.json), make
the real key with `neronet-sign setup` and add it with `neronet-sign trust`. A program built with only the test key
does not accept the real one, so install it again once.

## Checking and fetching a release

`release.Source` in `pkg/release` finds the newest release, checks its signature and downloads one file of it. It refuses
a version that is not newer, a file that differs by a byte, and anything that is not HTTPS. It is there for installers
and updaters to use. The same from a terminal, for scripts:

```sh
neronet-appctl update -installed v4.0.0                                                  # is there a newer one?
neronet-appctl update -installed v4.0.0 -file 'neronet-app_{version}_amd64.deb' -dir .    # download it, checked
neronet-appctl verify -installed v4.0.0 neronet-release.json neronet-app_4.1.0_amd64.deb  # check one you have
```

A version with a suffix is offered only to an installation that has one. With `verify`, leave `-installed` out and an
older genuine release passes too, so a script should always give it. The
first installation has no trusted program to check with: compare the key id that `neronet-sign public` prints with
one the owner gave you by another way.

## Changing the key

Add the new public key beside the old one with `neronet-sign trust` and release, signed with the old key. When every
client has that release, sign with the new key and remove the old one.

## What this does not do

- Nothing installs an update yet: these commands only find, check and download one.
- Whoever controls the download page can hide a new release. They cannot make a client accept a false or older one.
- Android has its own signature on the app package. It is separate, and this procedure does not touch its key.
- The images of the console and its backend are built from source by the installation and are not published.
