# syntax=docker/dockerfile:1.7
# Build context: repository root (the brand file and reference policies live there).
FROM node:22.21-bookworm-slim AS build
WORKDIR /repo/services/api
COPY services/api/package.json services/api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY brand.config.json /repo/brand.config.json
COPY services/api/ ./
RUN npm run build && npm prune --omit=dev

FROM node:22.21-bookworm-slim
ENV NODE_ENV=production \
    BRAND_CONFIG_PATH=/app/brand.config.json \
    MIGRATIONS_DIR=/app/migrations \
    POLICY_REFERENCE_DIR=/app/policies/reference
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /repo/services/api/package.json ./package.json
COPY --from=build /repo/services/api/node_modules ./node_modules
COPY --from=build /repo/services/api/dist ./dist
COPY services/api/migrations ./migrations
COPY policies/reference ./policies/reference
COPY brand.config.json ./brand.config.json
RUN mkdir -p /var/lib/platform/objects && chown -R node:node /var/lib/platform
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
# The same image runs the API (default), the worker ("node dist/src/worker.js"),
# migrations ("node dist/src/db/migrate.js") and the first-run seed ("node dist/src/db/seed.js").
CMD ["node", "dist/src/server.js"]
