FROM mcr.microsoft.com/playwright:v1.66.0-noble AS build

WORKDIR /repo

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY services/browser-agent/package.json services/browser-agent/package.json
COPY services/telegram-bot/package.json services/telegram-bot/package.json
COPY packages/protocol/package.json packages/protocol/package.json

RUN npm ci --no-audit --no-fund

COPY . .

RUN npm run build -w @rb/protocol \
    && npm run build -w @rb/browser-agent \
    && npm prune --omit=dev

FROM mcr.microsoft.com/playwright:v1.66.0-noble AS runtime

ENV NODE_ENV=production \
    HOME=/tmp \
    TMPDIR=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build /repo/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /repo/services/browser-agent/package.json ./services/browser-agent/package.json
COPY --from=build /repo/services/browser-agent/dist ./services/browser-agent/dist
COPY --from=build /repo/deploy/docker/browser-agent-entrypoint.sh /usr/local/bin/browser-agent-entrypoint

RUN mkdir -p /profile \
    && chmod 0755 /usr/local/bin/browser-agent-entrypoint \
    && chown -R pwuser:pwuser /profile /app

USER pwuser

EXPOSE 7001

ENTRYPOINT ["/usr/local/bin/browser-agent-entrypoint"]
CMD ["node", "services/browser-agent/dist/index.js"]
