#!/usr/bin/env bash
set -euo pipefail
umask 077

# libpq uses PGHOST, PGPORT, PGUSER and .pgpass. Keep Prisma URLs out of argv.
if [[ $# != 3 || ! "$2" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
  echo "Usage: bash scripts/database_archive.sh backup|restore DATABASE_NAME ARCHIVE_PATH" >&2
  exit 2
fi
case "$1" in
  backup)
    set -C
    pg_dump --format=custom --dbname="$2" > "$3"
    ;;
  restore)
    pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname="$2" < "$3"
    ;;
  *) exit 2 ;;
esac
