#!/bin/sh
# Container entrypoint for the MLS signal generator.
# Mounted volumes (Railway, some Docker setups) arrive owned by root. Fix ownership of /data while
# still root, keep it private (0700: it holds contract credentials), then run the command as the
# unprivileged "node" user. exec + su-exec keep the generator as PID 1, so SIGTERM reaches it.
set -e
mkdir -p /data
chown -R node:node /data
chmod 700 /data
exec su-exec node "$@"
