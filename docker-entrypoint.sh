#!/bin/sh
set -e

# The server never runs as root. When the container starts as root (the default),
# make sure the data directory belongs to the unprivileged bun user, which also fixes
# volumes created by older images that ran as root, then drop privileges.
# When started with --user, run as that user and leave ownership alone.
DATA_DIR="$(dirname "${CAPY_DB_PATH:-/data/capyllm.db}")"

if [ "$(id -u)" = "0" ]; then
  case "$DATA_DIR" in
    / | . | "")
      echo "[CapyLLM] CAPY_DB_PATH must point into a data directory (e.g. /data/capyllm.db), not $CAPY_DB_PATH" >&2
      exit 1
      ;;
  esac
  mkdir -p "$DATA_DIR"
  chown -R bun:bun "$DATA_DIR"
  exec su-exec bun "$@"
fi

# Schema migrations run inside the application at startup (src/db/migrate.ts),
# after a backup of the database to <data dir>/backups.
exec "$@"
