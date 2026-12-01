# Pinned Node 24 Linux base; no upstream Helper image or Python code is included.
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json next-env.d.ts next.config.ts ./
COPY src ./src
COPY public ./public
COPY tests ./tests
COPY scripts/collect-notices.mjs ./scripts/collect-notices.mjs
RUN npm run typecheck && npm test && npm run build && node scripts/collect-notices.mjs

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 DATA_DIR=/app/data
COPY --from=build --chown=1026:100 /app/.next/standalone ./
COPY --from=build --chown=1026:100 /app/.next/static ./.next/static
COPY --from=build --chown=1026:100 /app/public ./public
COPY --from=build --chown=1026:100 /app/third-party-notices ./third-party-notices
RUN mkdir -p /app/data /app/browser-control && chown 1026:100 /app/data /app/browser-control
USER 1026:100
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
LABEL org.opencontainers.image.title="WeWork IP Helper Next" org.opencontainers.image.version="1.0.0"
CMD ["node","server.js"]
