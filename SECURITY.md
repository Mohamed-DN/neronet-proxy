# Security Policy

## Status

NeroNet is not production software. It has had no external security audit and no
penetration test, and several parts of it are known to be incomplete (see
[`docs/HANDBOOK.md`](docs/HANDBOOK.md), section 6). Do not deploy it to protect
anything that matters until that changes.

Only the `main` branch is maintained. There are no supported releases.

## Reporting a Vulnerability

Do not open a public issue for a vulnerability. Report it privately through GitHub:
the repository's **Security** tab, **Report a vulnerability**.

Include what is affected, how to reproduce it, and what an attacker gains. A
suggested fix is welcome but not required.

Reports are handled by one maintainer, on a best-effort basis. Please allow time for
a fix before disclosing publicly; 90 days is the default we ask for. We will not take
legal action against anyone researching in good faith.

## Scope

In scope:

- The control plane: `console/backend` (API under `/api/` and the node bridge under
  `/v4/control/`)
- The console: `console/frontend`
- The node and data plane: `cmd/`, `pkg/`
- The deployment files in this repository: `docker-compose.yml`, `helm/`, `scripts/`

Out of scope: vulnerabilities in third-party dependencies (report them upstream),
social engineering, physical attacks, and volumetric denial of service.

## What is in place, and what is not

This section describes the code as it is. Where something is missing, it says so.

### Transport

- Between nodes: WireGuard through `wireguard-go` (`pkg/dataplane`). Each peer's
  pre-shared key is rotated from the static X25519 keys (`pkg/crypto/pskepoch`); that
  is classical and adds no post-quantum protection. The handshake itself is hybrid
  (X25519 and ML-KEM-768) between two nodes that both can, and `SOVEREIGN_POST_QUANTUM=required`
  refuses the others, and stock WireGuard devices unless the operator allows them ([ADR 0050](docs/adr/0050-hybrid-post-quantum-handshake.md)). It protects
  recorded traffic, not identity: that stays X25519.
- Console and API: the compose stack serves HTTPS with the certificate the operator mounts, and
  agrees on X25519MLKEM768 with clients that can.
  An internal CA service exists (`InternalCAService`) but nothing serves TLS with it yet.
- Nodes to control plane: HTTPS, required for a control plane on another machine.

### Authentication and authorisation

- Console sessions: HS256 JWT access tokens (15 minutes) and single-use refresh tokens
  (7 days), set as HttpOnly cookies and also returned in the response body. A refresh
  re-reads the user's role and status.
- TOTP multi-factor authentication, mandatory only where configured. A code is good once.
- Passwords chosen from now on have at least 8 characters and at most 72 bytes (what bcrypt
  reads). A sign-in does the same work whether or not the account has hidden passwords.
- Roles: a platform role (`super-admin` or `user`) and a role within an organisation
  (`owner`, `admin`, `network_admin`, `auditor`, `member`).
- OIDC single sign-on: authorization code flow with PKCE and a nonce, ID tokens
  verified against the provider's published keys. A sign-in can be finished only by the
  browser that started it, and the second factor this server requires is still asked for.
  There is no API or console page to
  configure it yet.
- Nodes: enrolment with a shared registration token or a pre-auth key, and a
  challenge that proves possession of the node's key. A node refuses a control plane
  on another machine whose address is not https.

### Audit

- An HMAC-SHA256 hash chain over the audit events, keyed with a secret used for
  nothing else, and Ed25519-signed checkpoints of its head. The chain detects edited,
  deleted and inserted events; the checkpoints detect truncation and wholesale
  rewrites, provided the checkpoint public key is recorded somewhere the server cannot
  write.
- Events are not tagged by organisation, so only the platform super-admin can read
  or export the whole ledger.

### Data at rest

- The database as a whole is not encrypted by the application. Encrypting the
  PostgreSQL volume is left to the operator.
- Organisation secrets are sealed (AES-256-GCM) with a data key per organisation:
  identity-provider client secrets, users' TOTP seeds and identity-provider refresh
  tokens. Data keys are wrapped with a key derived from `SOVEREIGN_SHRED_KEK_SECRET`,
  which is used for nothing else.
- Crypto-shredding an organisation destroys its data key, which makes those sealed
  secrets unreadable in the live database, deletes its nodes, rules, enrolment keys and
  compartments, and revokes its users. Other data (node rows, audit events) is deleted
  or kept, not encrypted, and backups keep it until they expire. A backup taken before
  the shred stays readable until `SOVEREIGN_SHRED_KEK_SECRET` is rotated and the old
  value destroyed.

### Supply chain

- A release is a list of files signed by the owner's key, which is on the owner's computer
  and not in CI ([docs/en/releasing.md](docs/en/releasing.md)). The signature is Ed25519
  and ML-DSA-87 together. `neronet-appctl verify` checks a download against the key built
  into the program. No release key exists yet, so today the command refuses everything.
  Clients do not update themselves.
- The release workflow signs the node image by digest (cosign, with a certificate of the
  workflow run) and records the provenance of the image and of every file. It has not run
  since it was rewritten.
- Actions are pinned by commit, and CI checks that each commit is the release it claims to
  be of its own project (`scripts/ci/check-action-pins.py`).
- `scripts/generate_sbom.sh` lists the direct dependencies named in `go.mod` and the
  two `package.json` files. It does not read lockfiles, so transitive dependencies
  and exact resolved versions are missing.
- `scripts/verify_reproducible_build.sh` builds the node twice in one container and
  compares the hashes. That shows the build is deterministic with one toolchain on
  one machine, not that it reproduces elsewhere.
- CI runs `govulncheck`, gitleaks over the history and CodeQL.

## Regulatory frameworks

No assessment against the GDPR or any other framework has been made, and this project
makes no claim of conformity with any of them.
[`compliance/compliance-mapping.md`](compliance/compliance-mapping.md) lists which
relevant controls exist in the code and in what state, as input for an operator's own
assessment.
