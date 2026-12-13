# syntax=docker/dockerfile:1.7
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.29-alpine

FROM node:22.21-bookworm-slim AS build
WORKDIR /repo/services/web
COPY services/web/package.json services/web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY brand.config.json /repo/brand.config.json
COPY services/web/ ./
RUN npm run build

FROM ${NGINX_IMAGE}
# API_UPSTREAM: where /v1 is proxied (the API service). CSP_CONNECT_EXTRA: extra connect-src
# origins, e.g. your OIDC issuer, so the browser can complete the PKCE token exchange.
ENV API_UPSTREAM=http://api:8080 CSP_CONNECT_EXTRA="" WEB_PORT=8080
COPY services/web/deploy/default.conf.template services/web/deploy/security-headers.inc.template /etc/nginx/templates/
COPY --from=build /repo/services/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s CMD sh -c 'wget -qO- "http://127.0.0.1:${WEB_PORT:-8080}/healthz" >/dev/null || exit 1'
