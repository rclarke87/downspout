# Downspout: one Bun process serving the UI and the API, SQLite on a mounted volume.
# Build:  docker build -t downspout .          Multi-arch: docker buildx build --platform linux/amd64,linux/arm64 .
FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
RUN bun run build

FROM oven/bun:1-alpine
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Downspout" \
      org.opencontainers.image.description="Self-hosted monthly surplus allocator: sends spare money into buckets in priority order." \
      org.opencontainers.image.source="https://github.com/rclarke87/downspout" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
WORKDIR /app
ENV NODE_ENV=production PORT=8210 DATA_DIR=/data DIST_DIR=/app/dist
COPY package.json ./
COPY src ./src
COPY --from=build /app/dist ./dist
# /data holds downspout.db (+ WAL files). A named volume works as is; for a bind mount, chown it to uid 1000 (the bun user).
RUN mkdir -p /data && chown bun:bun /data
VOLUME ["/data"]
USER bun
EXPOSE 8210
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8210/healthz >/dev/null || exit 1
CMD ["bun", "run", "src/server/index.ts"]
