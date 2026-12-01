FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright BROWSER_WORKER_PORT=3001
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund \
 && node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/browser-control /app/tmp \
 && chown -R 1026:100 /run/browser-control /app/tmp \
 && chmod -R a+rX /ms-playwright
COPY --chown=1026:100 src ./src
COPY --chown=1026:100 tests ./tests
COPY --chown=1026:100 scripts/smoke.mjs ./scripts/smoke.mjs
COPY --chown=1026:100 scripts/keyboard-regression.mjs ./scripts/keyboard-regression.mjs
COPY --chown=1026:100 scripts/qrcode-regression.mjs ./scripts/qrcode-regression.mjs
COPY --chown=1026:100 seccomp_profile.json seccomp_profile.upstream.json THIRD_PARTY_NOTICES.md THIRD-PARTY-LICENSE.txt ./security/
RUN npm test
USER 1026:100
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
LABEL org.opencontainers.image.title="WeWork IP Helper isolated browser" org.opencontainers.image.version="1.0.0"
CMD ["node","src/server.mjs"]
