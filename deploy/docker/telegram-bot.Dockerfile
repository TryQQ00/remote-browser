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

RUN npm run build -w @rb/telegram-bot \
    && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/services/telegram-bot/package.json ./services/telegram-bot/package.json
COPY --from=build /repo/services/telegram-bot/dist ./services/telegram-bot/dist

RUN chown -R node:node /app

USER node

EXPOSE 8081

CMD ["node", "services/telegram-bot/dist/index.js"]
