# The storage server's image. Built from the repository root: docker build -f server/Dockerfile .
# Runs as any user with a read-only root; it writes only to FILES_DIR.
FROM docker.io/library/node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM docker.io/library/node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server/*.mjs ./server/
USER 1000
EXPOSE 8080
CMD ["node", "/app/server/server.mjs"]
