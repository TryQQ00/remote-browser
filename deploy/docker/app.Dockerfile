FROM node:24-bookworm-slim AS build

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
    && npm run build -w @rb/server \
    && npm run build -w @rb/web \
    && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build /repo/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /repo/apps/server/package.json ./apps/server/package.json
COPY --from=build /repo/apps/server/dist ./apps/server/dist
COPY --from=build /repo/apps/web/dist ./web

RUN mkdir -p /app/data \
    && chown -R node:node /app/data /app

USER node

EXPOSE 3000

CMD ["node", "apps/server/dist/index.js"]
