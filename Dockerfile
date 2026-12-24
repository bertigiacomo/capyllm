# ==========================================
# Multi-stage Bun build for CapyLLM
# ==========================================

# Stage 1: frontend bundle
FROM oven/bun:1.3-alpine AS frontend-builder
WORKDIR /app/frontend

COPY frontend/package.json frontend/bun.lock ./
RUN bun install --frozen-lockfile

COPY frontend/ ./
RUN bun run build

# Stage 2: server
FROM oven/bun:1.3-alpine AS runner
WORKDIR /app

# su-exec lets the entrypoint fix /data ownership as root, then drop to the bun user
RUN apk add --no-cache su-exec

ENV NODE_ENV=production
ENV PORT=3000
ENV CAPY_DB_PATH=/data/capyllm.db

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY src ./src
COPY migrations ./migrations
COPY tsconfig.json ./
COPY docker-entrypoint.sh /docker-entrypoint.sh
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist
RUN chmod 0755 /docker-entrypoint.sh && mkdir -p /data && chown bun:bun /data

EXPOSE 3000
VOLUME ["/data"]

# No curl in the image: the health check uses Bun's fetch
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["bun", "src/index.ts"]
