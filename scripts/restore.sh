#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $EUID -ne 0 ]]; then
  echo "Run this restore script as root." >&2
  exit 1
fi

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: scripts/restore.sh backups/db-YYYYMMDDTHHMMSSZ.sqlite.gz [backups/files-YYYYMMDDTHHMMSSZ.tar.gz]" >&2
  exit 1
fi

source_file="$1"
file_name="$(basename "$source_file")"

[[ "$file_name" =~ ^db-[0-9TZ]+\.sqlite\.gz$ ]] || {
  echo "Expected a database snapshot named backups/db-*.sqlite.gz." >&2
  exit 1
}

if [[ ! -f "backups/${file_name}" ]]; then
  echo "Backup not found: backups/${file_name}" >&2
  exit 1
fi

files_archive=""
if [[ $# -eq 2 ]]; then
  files_archive="$(basename "$2")"
  [[ "$files_archive" =~ ^files-[0-9TZ]+\.tar\.gz$ ]] || {
    echo "Expected a files archive named backups/files-*.tar.gz." >&2
    exit 1
  }
  if [[ ! -f "backups/${files_archive}" ]]; then
    echo "Files archive not found: backups/${files_archive}" >&2
    exit 1
  fi
  tar -tzf "backups/${files_archive}" >/dev/null
fi

restore_tmp="$(mktemp "backups/.restore-${file_name%.sqlite.gz}.XXXXXX")"
cleanup() {
  rm -f "$restore_tmp"
}
trap cleanup EXIT

gzip -dc "backups/${file_name}" > "$restore_tmp"
expected_sha="$(sha256sum "$restore_tmp" | awk '{print $1}')"

echo "Stopping the app container..."
docker compose stop app

echo "Restoring the database from backups/${file_name}..."
docker compose run --rm --no-deps -T --entrypoint sh app -c '
  set -eu
  restore_tmp=/app/data/remote-browser.db.restore
  trap "rm -f \"$restore_tmp\"" EXIT
  cat > "$restore_tmp"
  actual_sha="$(sha256sum "$restore_tmp" | awk "{print \$1}")"
  if [ "$actual_sha" != "$1" ]; then
    echo "Restore checksum mismatch; keeping the existing database." >&2
    exit 1
  fi
  rm -f /app/data/remote-browser.db /app/data/remote-browser.db-wal /app/data/remote-browser.db-shm
  mv "$restore_tmp" /app/data/remote-browser.db
' _ "$expected_sha" < "$restore_tmp"

if [[ -n "$files_archive" ]]; then
  echo "Restoring user files from backups/${files_archive}..."
  docker compose run --rm --no-deps -T --entrypoint sh app -c '
    set -eu
    rm -rf /app/data/files /app/data/shared-files
    tar --no-same-owner -C /app/data -xzf -
  ' < "backups/${files_archive}"
else
  echo "User files were not restored; pass the matching files-*.tar.gz as the second argument." >&2
fi

echo "Starting the app container..."
docker compose start app

echo "Database restored. The .env, Nginx and TLS state are not restored by this script."
echo "Use the matching config-*.tar.gz archive and your certificate backups if those need recovery."
