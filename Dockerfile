FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production UV_THREADPOOL_SIZE=16
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY src/db/schema.sql ./src/db/schema.sql
# Drop the bundled npm/npx CLI from the runtime image. The app runs `node` directly
# and never invokes npm, so npm's vendored deps (tar, glob, minimatch) only add CVE
# noise to image scans without being reachable at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
USER node
# Production: run behind a TLS proxy and bind loopback (set HOST=127.0.0.1);
# set a unique POSTGRES_PASSWORD rather than the local-only default.
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
