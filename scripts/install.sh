#!/usr/bin/env bash
# NeroNet v4 - One-Command Installer (WP-601)
# Usage: bash scripts/install.sh [--profile standard|regulated]
#
# Run it from a checkout of the repository. The compose file builds the console, the
# backend, the backup job and the node from the source tree and reads its TLS files
# from certs/; a release publishes only the binaries, the Helm chart and the node
# image, so a bare download of this script cannot start the stack. Without the source
# tree the installer stops with an error that says so, before it changes anything.
#
# Rerunning it is safe: an existing .env (secrets, and the database password the data
# volume was created with) is kept as it is. The install fails, with a non-zero exit,
# when the stack does not become healthy. No secret is ever printed.
set -euo pipefail

NERONET_VERSION="4.0.0-rc1"
INSTALL_DIR="${NERONET_INSTALL_DIR:-/opt/neronet}"
DATA_DIR="${NERONET_DATA_DIR:-/var/lib/neronet}"
PROFILE="${NERONET_PROFILE:-standard}"
SYSTEMD_UNIT="neronet.service"
HEALTH_TIMEOUT="${NERONET_INSTALL_HEALTH_TIMEOUT:-120}"
# postgres, valkey, backend and the console: the services with a health check.
HEALTHY_SERVICES="${NERONET_INSTALL_HEALTHY_SERVICES:-4}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
info()    { echo -e "${BLUE}[NeroNet]${NC} $*"; }
success() { echo -e "${GREEN}[OK]${NC} $*"; }
warn()    { echo -e "${YELLOW}[!]${NC} $*"; }
err()     { echo -e "${RED}[ERR]${NC} $*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)     PROFILE="$2";     shift 2 ;;
    # Accepted before and then ignored. It configures nothing this installer sets up, so
    # it is refused rather than letting an operator believe it took effect.
    --control-url) err "--control-url is not supported by this installer" ;;
    --help|-h) echo "Usage: $0 [--profile standard|regulated]"; exit 0 ;;
    *) err "Unknown: $1" ;;
  esac
done

check_root() { [[ $EUID -eq 0 ]] || err "Run as root: sudo bash install.sh"; }

detect_runtime() {
  if command -v podman &>/dev/null; then COMPOSE_CMD="podman compose"
  elif command -v docker &>/dev/null; then COMPOSE_CMD="docker compose"
  else err "Neither Podman nor Docker found."; fi
  success "Runtime: ${COMPOSE_CMD}"
}

generate_env() {
  # A new .env on a rerun would hand the stack fresh secrets and a database password
  # the existing data volume was not created with: keep what is there.
  local env="${INSTALL_DIR}/.env" name
  if [[ -s "$env" ]]; then
    for name in POSTGRES_PASSWORD SOVEREIGN_{JWT_SECRET,REFRESH_SECRET,AUDIT_HMAC_SECRET,SHRED_KEK_SECRET,ADMIN_PASS,REGISTRATION_TOKEN}; do
      grep -qE "^${name}=.+" "$env" || err "${env} has no ${name}, and the stack does not start without it. Put the file back from a backup, or, if this server never ran, delete it and run the installer again."
    done
    info "Keeping the existing ${env}"
    return 0
  fi
  [[ ! -e "$env" ]] || warn "${env} is empty, probably from a power cut, and is written anew. If this server ran before, its database opens only with the old file: put that back from a backup."
  local jwt refresh audit_hmac shred_kek admin_pass reg_token pg_pass
  jwt=$(openssl rand -base64 48)
  refresh=$(openssl rand -base64 48)
  audit_hmac=$(openssl rand -base64 48)
  shred_kek=$(openssl rand -base64 48)
  admin_pass=$(openssl rand -base64 18 | tr -d '+/=' | head -c 20)
  reg_token=$(openssl rand -hex 32)
  pg_pass=$(openssl rand -base64 18 | tr -d '+/=' | head -c 20)

  # Under its name only once it is whole and on the disk.
  ( umask 077; cat > "${env}.new" ) <<ENVEOF
POSTGRES_PASSWORD=${pg_pass}
SOVEREIGN_JWT_SECRET=${jwt}
SOVEREIGN_REFRESH_SECRET=${refresh}
SOVEREIGN_AUDIT_HMAC_SECRET=${audit_hmac}
SOVEREIGN_SHRED_KEK_SECRET=${shred_kek}
SOVEREIGN_ADMIN_PASS=${admin_pass}
SOVEREIGN_REGISTRATION_TOKEN=${reg_token}
NERONET_CONSOLE_PORT=8443
NERONET_API_PORT=8081
SOVEREIGN_FEATURE_CLOUD_PC=false
NERONET_MAX_NETMAP_STALENESS_SECONDS=86400
ENVEOF
  chmod 600 "${env}.new"
  sync
  mv -f "${env}.new" "$env"
  sync

  success "Wrote ${INSTALL_DIR}/.env (mode 600, readable by root only)"
  info "Admin user: admin. Its password is SOVEREIGN_ADMIN_PASS in that file; it is not printed."
}

# Fast transfers lose packets with the queues a Linux system starts with (scripts/ops/udp-queues.sh). Only raises them.
# Inside a container or on a locked-down host this is not allowed; the server works all the same.
raise_queues() {
  if sh "${SRC_DIR}/scripts/ops/udp-queues.sh" apply 2>/dev/null; then
    success "UDP queues are large enough"
  else
    warn "Could not raise the UDP queues of this system: fast transfers may be slower. See docs/en/admin-guide.md, \"Room for fast transfers\""
  fi
}

install_systemd() {
  cat > "/etc/systemd/system/${SYSTEMD_UNIT}" <<SVCEOF
[Unit]
Description=NeroNet v4 Sovereign Mesh
Requires=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${SRC_DIR}
EnvironmentFile=${INSTALL_DIR}/.env
ExecStart=${COMPOSE_CMD} up -d --remove-orphans
ExecReload=${COMPOSE_CMD} up -d --remove-orphans
ExecStop=${COMPOSE_CMD} down
TimeoutStartSec=300
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
SVCEOF
  systemctl daemon-reload
  systemctl enable "${SYSTEMD_UNIT}"
  # The unit stays active after its command has ended, and a start of an active one does nothing.
  systemctl reload-or-restart "${SYSTEMD_UNIT}"
  success "Systemd service active"
}

wait_healthy() {
  info "Waiting for services (up to ${HEALTH_TIMEOUT}s)..."
  local end=$((SECONDS + HEALTH_TIMEOUT))
  while [[ $SECONDS -lt $end ]]; do
    # "(healthy)" only: a bare "healthy" also matches "(unhealthy)".
    local h; h=$(${COMPOSE_CMD} ps 2>/dev/null | grep -c "(healthy)" || true)
    [[ "$h" -ge "$HEALTHY_SERVICES" ]] && { success "Services healthy!"; return 0; }
    echo -n "."; sleep 5
  done
  warn "Not healthy after ${HEALTH_TIMEOUT}s - check: ${COMPOSE_CMD} ps"
  return 1
}

# The repository checkout the installer runs from: the stack is started from there, so
# the relative build contexts and certs/ paths in docker-compose.yml resolve.
require_source_tree() {
  SRC_DIR="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)" || SRC_DIR=""
  [[ -n "$SRC_DIR" && -f "$SRC_DIR/docker-compose.yml" ]]     || err "No docker-compose.yml next to the installer. Run it from a checkout of the repository: git clone <repository> && sudo bash <repository>/scripts/install.sh"
  local ctx
  for ctx in console/backend/Dockerfile console/frontend/Dockerfile docker/backup/Dockerfile docker/Dockerfile.node; do
    [[ -f "$SRC_DIR/$ctx" ]]       || err "$SRC_DIR/$ctx is missing. The stack builds its images from the source tree, which a release download does not include: clone the repository and run scripts/install.sh from it."
  done
  local tls
  for tls in certs/server.crt certs/server.key; do
    [[ -f "$SRC_DIR/$tls" ]]       || err "$SRC_DIR/$tls is missing. Create the TLS files first: sh scripts/dev/gen-certs.sh"
  done
  COMPOSE_CMD="${COMPOSE_CMD} --project-directory ${SRC_DIR} --env-file ${INSTALL_DIR}/.env -f ${SRC_DIR}/docker-compose.yml"
}

main() {
  check_root
  detect_runtime
  require_source_tree
  mkdir -p "${INSTALL_DIR}" "${DATA_DIR}"

  generate_env
  # Before the start, which takes images that are there as they are.
  ${COMPOSE_CMD} build
  raise_queues

  if command -v systemctl &>/dev/null; then
    install_systemd
  else
    ${COMPOSE_CMD} up -d
  fi

  wait_healthy || err "Installation failed: the stack did not become healthy"
  success "NeroNet v4 installed!"
  echo "  Console -> https://127.0.0.1:8443"
  echo "  API     -> http://127.0.0.1:8081/api/health"
}

main "$@"
