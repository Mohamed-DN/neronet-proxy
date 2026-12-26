#!/bin/sh
# Stands in for a power cut on a machine with Podman: every container of the projects given ends at once, and then
# systemd starts what is enabled, as it does with the machine. Used by the tests of the guided setup.
set -eu
ctl=systemctl
folder=/etc/systemd/system
if [ "$(id -u)" != 0 ]; then
  ctl='systemctl --user'
  folder=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
fi
for project in "$@"; do
  ids=$(podman ps --quiet --filter "label=com.docker.compose.project=$project")
  # shellcheck disable=SC2086 # one word for each container
  [ -z "$ids" ] || podman kill $ids >/dev/null
done
for unit in "$folder"/neronet-*.service; do
  name=$(basename "$unit")
  if [ -e "$unit" ] && $ctl is-enabled --quiet "$name"; then
    $ctl restart "$name"
  fi
done
