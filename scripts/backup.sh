#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $EUID -ne 0 ]]; then
  echo "Run this backup script as root so the snapshot cannot be read by the app user." >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo ".env is missing." >&2
  exit 1
fi

umask 077
install -d -m 700 -o root -g root backups

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
snapshot="db-${stamp}.sqlite"
tmp_name=".backup-${stamp}.sqlite"

cleanup() {
  docker compose exec -T app rm -f "/app/data/${tmp_name}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

gzip_path="backups/${snapshot}"

# Run as the same unprivileged user as the server. The temporary snapshot
# lives in the data volume and is immediately copied out to the root-only
# host backup directory.
docker compose exec -T app \
  node apps/server/dist/cli.js backup --out "/app/data/${tmp_name}"
docker compose cp "app:/app/data/${tmp_name}" "${gzip_path}"
docker compose exec -T app rm -f "/app/data/${tmp_name}"

gzip -9 -- "${gzip_path}"

config_items=(.env docker-compose.yml deploy)
if [[ -d .secrets ]]; then
  config_items+=(.secrets)
fi
tar -czf "backups/config-${stamp}.tar.gz" "${config_items[@]}"

docker compose exec -T app sh -c '
  set -eu
  dirs=""
  [ -d /app/data/files ] && dirs="$dirs files"
  [ -d /app/data/shared-files ] && dirs="$dirs shared-files"
  [ -n "$dirs" ] || exit 3
  tar -C /app/data -czf - $dirs
' > "backups/files-${stamp}.tar.gz" || {
  rm -f "backups/files-${stamp}.tar.gz"
  echo "No user files or shared files directory yet; skipping the files archive." >&2
}

chmod 600 backups/*

keep_days="${KEEP_DAYS:-14}"
find backups -maxdepth 1 -type f \
  \( -name 'db-*.sqlite.gz' -o -name 'files-*.tar.gz' -o -name 'config-*.tar.gz' \) \
  -mtime "+${keep_days}" -delete

if [[ -f "backups/files-${stamp}.tar.gz" ]]; then
  echo "Backup complete: db-${stamp}.sqlite.gz, config-${stamp}.tar.gz and files-${stamp}.tar.gz"
else
  echo "Backup complete: db-${stamp}.sqlite.gz and config-${stamp}.tar.gz (files archive skipped: no user/shared files yet)"
fi
echo "Backups are root-only in $(pwd)/backups. Copy them offsite in encrypted form."
