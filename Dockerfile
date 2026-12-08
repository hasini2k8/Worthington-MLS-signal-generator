# MLS scraper signal generator. The generator uses no npm packages (pg is only for the CLI's database),
# so the image is the Node runtime plus src/.
#   docker build -t mls-generator .
#   docker run --env-file .env -p 8791:8791 -v mls-data:/data mls-generator
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8791 \
    GENERATOR_WATCH_FILE=/data/watches.json \
    GENERATOR_SNAPSHOT_DIR=/data/mls-snapshots

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY scripts/doctor.js ./scripts/doctor.js

# Watches (with contract credentials) and snapshots live on a volume, owned by the unprivileged user.
# Hosts such as Railway mount volumes owned by root, so the entrypoint fixes ownership as root and
# then runs the generator as "node" (su-exec keeps it PID 1, so SIGTERM still reaches Node).
COPY scripts/docker-entrypoint.sh /usr/local/bin/entrypoint
RUN apk add --no-cache su-exec && sed -i 's/\r$//' /usr/local/bin/entrypoint && chmod +x /usr/local/bin/entrypoint \
 && mkdir -p /data && chown node:node /data
# Mount a volume at /data (docker run -v mls-data:/data, or the host's volume setting). No VOLUME line:
# Railway refuses Dockerfiles that declare one.

EXPOSE 8791
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

# SIGTERM triggers the graceful shutdown in src/signal/index.js (SHUTDOWN_TIMEOUT_MS, default 60 s).
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["node", "src/signal/index.js"]
