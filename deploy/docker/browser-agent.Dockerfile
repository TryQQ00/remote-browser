FROM golang:1.25-bookworm AS media-deps

WORKDIR /src
COPY services/media/go.mod services/media/go.sum ./
RUN go mod download
RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config libx11-dev libxcomposite-dev libxdamage-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
      && rm -rf /var/lib/apt/lists/*

FROM media-deps AS media
COPY services/media/ ./
RUN go test ./... && go build -trimpath -ldflags="-s -w" -o /out/rb-media .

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

# Optional headed mode (BROWSER_ENGINE=chrome-headed). The Chromium bundled
# with Playwright remains the default; Google Chrome is installed alongside it
# because Cloudflare challenges the Playwright Chromium build even when headed.
ARG GOOGLE_CHROME_VERSION=159.0.8154.112-1
# Playwright's base image installs extra fonts for cross-locale test pages.
# On production this font set causes Cloudflare to challenge headed Chrome;
# keeping the smaller desktop-like set matches the diagnostic image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl fluxbox x11-utils \
    && curl -fsSL -o /tmp/google-chrome.deb \
         "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${GOOGLE_CHROME_VERSION}_amd64.deb" \
    && apt-get install -y /tmp/google-chrome.deb \
    && apt-get purge -y \
      fonts-noto-color-emoji \
      fonts-tlwg-loma \
      fonts-tlwg-loma-otf \
      fonts-unifont \
      fonts-wqy-zenhei \
    && apt-get install -y --no-install-recommends fonts-dejavu-extra \
    && fc-cache -f \
    && rm -f /tmp/google-chrome.deb \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      libxcomposite1 libxdamage1 gstreamer1.0-plugins-base gstreamer1.0-plugins-ugly \
      && rm -rf /var/lib/apt/lists/*
COPY --from=media /out/rb-media /usr/local/bin/rb-media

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
