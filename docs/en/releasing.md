# Releasing NeroNet

A pushed tag builds the files and leaves a draft release. The owner signs the list of its files on
their own computer and publishes. The signing key is never given to GitHub, to the console or to a
server, so none of them can make a release that a client accepts.

## Once: make the release key

On the owner's own computer:

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign keygen -name owner-2026 -out release.key > release.pub
```

- `release.key` is the private key, encrypted with the passphrase the program asks for. Keep two copies on
  media that are not always connected. A lost key cannot be recovered; a new one has to reach every client
  through an update that the old one cannot vouch for.
- `release.pub` is public. Put it in the list of [`pkg/release/roots.json`](../../pkg/release/roots.json), as an
  element of `signers`, and release from that commit. A program built before that says that it carries no
  release key and checks nothing.

The key is a pair, Ed25519 and ML-DSA-87 (FIPS 204), and a client accepts a release only when both signatures
are valid.

## Every release

1. Push the tag. `.github/workflows/release.yml` builds, signs the node image with a certificate of that workflow
   run (cosign), records the provenance of every file and creates a draft.
2. Download the files of the draft and check that this repository's workflow built them:

   ```sh
   gh release download v4.1.0 --dir release && cd release
   for f in *; do gh attestation verify "$f" --repo OWNER/REPOSITORY || break; done
   ```

3. Sign the list. The packages built elsewhere (Windows, macOS, Android, deb) go in the same folder first, so that
   the list names them too.

   ```sh
   neronet-sign release -key ../release.key -version v4.1.0 -commit "$(git rev-parse 'v4.1.0^{commit}')" \
     -out neronet-release.json *
   ```

4. Add the list and publish:

   ```sh
   gh release upload v4.1.0 neronet-release.json && gh release edit v4.1.0 --draft=false
   ```

## Checking a download

With a NeroNet client already on the computer:

```sh
neronet-appctl verify -installed v4.0.0 neronet-release.json neronet-app_4.1.0_amd64.deb
```

It fails for a file that was changed, renamed or left out of the list, for a list signed by another key, and for a
release older than the one installed. The first installation has no trusted program to check with: compare the key
id that `neronet-sign public` prints with one the owner gave you by another way.

## Changing the key

Add the new public key to `roots.json` beside the old one and release, signed with the old key. When every client
has that release, sign with the new key and remove the old one.

## What this does not do

- Clients do not update themselves, so nothing checks a release unless a person or a script runs the command.
- Android has its own signature on the app package. It is separate, and this procedure does not touch its key.
- The images of the console and its backend are built from source by the installation and are not published.
