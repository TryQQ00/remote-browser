#!/usr/bin/env node
/**
 * Generates docker-compose.yml for a fixed number of browser slots.
 *
 * Each slot gets its own Chromium container and its own pair of internal
 * Docker networks. The browser container has no route to the public internet:
 * it reaches the app on ctl-<n> and Squid on egress-<n>, and Squid is the only
 * service attached to the public network.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let slots = 5;
let output = path.join(root, "docker-compose.yml");

for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--slots") {
    slots = Number(args[index + 1]);
    index += 1;
  } else if (args[index] === "--out") {
    output = path.resolve(args[index + 1] ?? "");
    index += 1;
  } else if (args[index] === "--help") {
    process.stdout.write("Usage: node scripts/render-compose.mjs [--slots N] [--out FILE]\n");
    process.exit(0);
  }
}

if (!Number.isInteger(slots) || slots < 1 || slots > 32) {
  process.stderr.write("--slots must be an integer from 1 to 32\n");
  process.exit(1);
}

const slotIds = Array.from({ length: slots }, (_, index) => index + 1);
const browserSlots = slotIds.map((number) => `slot-${number}=ws://browser-${number}:7001`).join(",");
const appNetworks = ["edge", "bot-ctl", ...slotIds.map((number) => `ctl-${number}`)];
const proxyNetworks = ["public", ...slotIds.map((number) => `egress-${number}`)];

const appNetworkYaml = appNetworks.map((name) => `      - ${name}`).join("\n");
const proxyNetworkYaml = proxyNetworks.map((name) => `      - ${name}`).join("\n");

const browserServices = slotIds
  .map(
    (number) => `  browser-${number}:
    build:
      context: .
      dockerfile: deploy/docker/browser-agent.Dockerfile
      args:
        GOOGLE_CHROME_VERSION: \${GOOGLE_CHROME_VERSION:-159.0.8154.112-1}
    image: remote-browser-agent:\${IMAGE_TAG:-local}
    restart: unless-stopped
    init: true
    env_file:
      - ./.secrets/agent-slot-${number}.env
    environment:
      NODE_ENV: production
      AGENT_ID: slot-${number}
      WEBRTC_UDP_PORT: "${42000+number}"
      WEBRTC_PUBLIC_IP: \${WEBRTC_PUBLIC_IP:-}
      WEBRTC_DEFAULT_FPS: \${WEBRTC_DEFAULT_FPS:-18}
      WEBRTC_MAX_FPS: \${WEBRTC_MAX_FPS:-30}
      WEBRTC_DEFAULT_BITRATE_KBPS: \${WEBRTC_DEFAULT_BITRATE_KBPS:-1800}
      WEBRTC_MAX_BITRATE_KBPS: \${WEBRTC_MAX_BITRATE_KBPS:-3000}
      WEBRTC_ADAPTIVE_QUALITY: \${WEBRTC_ADAPTIVE_QUALITY:-true}
      WEBRTC_XSHM: \${WEBRTC_XSHM:-false}
      WEBRTC_TEXT_REFRESH: \${WEBRTC_TEXT_REFRESH:-false}
      AGENT_HOST: 0.0.0.0
      AGENT_PORT: "7001"
      APP_INTERNAL_URL: http://app:3000
      PROFILE_DIR: /profile
      EGRESS_PROXY: http://egress-proxy:3128
      IDLE_UNLOAD_MINUTES: \${IDLE_UNLOAD_MINUTES:-120}
      MAX_FILE_BYTES: \${MAX_UPLOAD_BYTES:-104857600}
      LOG_LEVEL: \${LOG_LEVEL:-info}
      BROWSER_ENGINE: \${BROWSER_ENGINE_SLOT_${number}:-\${BROWSER_ENGINE:-chromium}}
      BROWSER_EXECUTABLE_PATH: \${BROWSER_EXECUTABLE_PATH:-}
      BROWSER_LOCALE: \${BROWSER_LOCALE:-}
      BROWSER_TIMEZONE: \${BROWSER_TIMEZONE:-}
    volumes:
      - browser-profile-${number}:/profile
      - ./deploy/docker/remote-display.json:/etc/opt/chrome/policies/managed/remote-display.json:ro
    networks:
      - ctl-${number}
      - egress-${number}
    depends_on:
      egress-proxy:
        condition: service_healthy
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:7001/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 20s
    read_only: true
    tmpfs:
      - /tmp:size=256m,mode=1777
      - /run:size=16m,mode=755
    shm_size: 256m
    pids_limit: 400
    mem_limit: \${BROWSER_MEMORY:-1g}
    cpus: \${BROWSER_CPUS:-1.5}
    cpu_shares: 768
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
      - seccomp=./deploy/docker/chromium-seccomp.json
    logging: *default-logging`,
  )
  .join("\n\n");

const networkDefinitions = [
  "  edge: {}",
  "  public: {}",
  "  bot-ctl:\n    internal: true",
  ...slotIds.map((number) => `  ctl-${number}:\n    internal: true`),
  ...slotIds.map((number) => `  egress-${number}:\n    internal: true`),
].join("\n");

const volumeDefinitions = [
  "  rb-data: {}",
  ...slotIds.map((number) => `  browser-profile-${number}: {}`),
].join("\n");

const compose = `# GENERATED FILE. Re-run scripts/render-compose.mjs after changing the slot count.
name: remote-browser

x-logging: &default-logging
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"

services:
  app:
    build:
      context: .
      dockerfile: deploy/docker/app.Dockerfile
    image: remote-browser-app:\${IMAGE_TAG:-local}
    restart: unless-stopped
    init: true
    environment:
      NODE_ENV: \${APP_NODE_ENV:-production}
      APP_PORT: "3000"
      APP_HOST: 0.0.0.0
      DATA_DIR: /app/data
      WEB_DIST_DIR: /app/web
      PUBLIC_ORIGIN: \${PUBLIC_ORIGIN:?set PUBLIC_ORIGIN in .env}
      COOKIE_SECURE: \${COOKIE_SECURE:-true}
      SESSION_TTL_HOURS: \${SESSION_TTL_HOURS:-168}
      AGENT_SHARED_SECRET: \${AGENT_SHARED_SECRET:?set AGENT_SHARED_SECRET in .env}
      INTERNAL_API_SECRET: \${INTERNAL_API_SECRET:?set INTERNAL_API_SECRET in .env}
      BOT_INTERNAL_SECRET: \${BOT_INTERNAL_SECRET:?set BOT_INTERNAL_SECRET in .env}
      TELEGRAM_BOT_USERNAME: \${TELEGRAM_BOT_USERNAME:-}
      TELEGRAM_ADMIN_ID: \${TELEGRAM_ADMIN_ID:-}
      TELEGRAM_ADMIN_USERNAME: \${TELEGRAM_ADMIN_USERNAME:-admin}
      MAGIC_LINK_TTL_MINUTES: \${MAGIC_LINK_TTL_MINUTES:-5}
      TELEGRAM_INVITE_TTL_MINUTES: \${TELEGRAM_INVITE_TTL_MINUTES:-1440}
      BROWSER_SLOTS: "${browserSlots}"
      MAX_ACTIVE_WORKSPACES: \${MAX_ACTIVE_WORKSPACES:-3}
      WORKSPACE_RECONNECT_GRACE_SECONDS: \${WORKSPACE_RECONNECT_GRACE_SECONDS:-30}
      STREAM_TRANSPORT: \${STREAM_TRANSPORT:-websocket}
${slotIds.map(n => `      STREAM_TRANSPORT_SLOT_${n}: \${STREAM_TRANSPORT_SLOT_${n}:-}`).join("\n")}
      WEBRTC_FALLBACK_ENABLED: \${WEBRTC_FALLBACK_ENABLED:-true}
      WEBRTC_RELAY_ONLY: \${WEBRTC_RELAY_ONLY:-false}
      TURN_URLS: \${TURN_URLS:-}
      TURN_SECRET: \${TURN_SECRET:-}
      APP_INTERNAL_URL: http://app:3000
      START_URL: \${START_URL:-https://example.com/}
      MAX_UPLOAD_BYTES: \${MAX_UPLOAD_BYTES:-104857600}
      USER_QUOTA_BYTES: \${USER_QUOTA_BYTES:-524288000}
      SHARED_QUOTA_BYTES: \${SHARED_QUOTA_BYTES:-1073741824}
      FILE_RETENTION_DAYS: \${FILE_RETENTION_DAYS:-7}
      SHARED_FILE_RETENTION_DAYS: \${SHARED_FILE_RETENTION_DAYS:-365}
      LOGIN_WINDOW_MINUTES: \${LOGIN_WINDOW_MINUTES:-10}
      LOGIN_MAX_FAILURES: \${LOGIN_MAX_FAILURES:-5}
      LOGIN_LOCK_MINUTES: \${LOGIN_LOCK_MINUTES:-15}
      IP_MAX_FAILURES: \${IP_MAX_FAILURES:-30}
      LOG_LEVEL: \${LOG_LEVEL:-info}
      TRUST_PROXY: "true"
    ports:
      - "127.0.0.1:3000:3000"
${slotIds.map(n => `      - "\${WEBRTC_PUBLIC_IP:-127.0.0.1}:${42000+n}:${42000+n}/udp"`).join("\n")}
    volumes:
      - rb-data:/app/data
    networks:
${appNetworkYaml}
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:3000/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 20s
    read_only: true
    tmpfs:
      - /tmp:size=64m,mode=1777
    mem_limit: 512m
    cpus: 0.75
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging: *default-logging

  bot:
    build:
      context: .
      dockerfile: deploy/docker/telegram-bot.Dockerfile
    image: remote-browser-bot:\${IMAGE_TAG:-local}
    restart: unless-stopped
    init: true
    environment:
      NODE_ENV: production
      TELEGRAM_BOT_TOKEN: \${TELEGRAM_BOT_TOKEN:-}
      TELEGRAM_BOT_USERNAME: \${TELEGRAM_BOT_USERNAME:-}
      TELEGRAM_ADMIN_ID: \${TELEGRAM_ADMIN_ID:-}
      APP_INTERNAL_URL: http://app:3000
      BOT_INTERNAL_SECRET: \${BOT_INTERNAL_SECRET:?set BOT_INTERNAL_SECRET in .env}
      TELEGRAM_API_ROOT: \${TELEGRAM_API_ROOT:-https://api.telegram.org}
      BOT_HEALTH_PORT: "8081"
      BOT_HEALTH_HOST: "127.0.0.1"
      LOG_LEVEL: \${LOG_LEVEL:-info}
    networks:
      - bot-ctl
      - public
    depends_on:
      app:
        condition: service_healthy
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:8081/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
    read_only: true
    tmpfs:
      - /tmp:size=64m,mode=1777
    mem_limit: 256m
    cpus: 0.25
    pids_limit: 128
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging: *default-logging

${browserServices}

  egress-proxy:
    build:
      context: .
      dockerfile: deploy/docker/egress-proxy.Dockerfile
    image: remote-browser-egress:\${IMAGE_TAG:-local}
    restart: unless-stopped
    init: true
    networks:
${proxyNetworkYaml}
    read_only: true
    tmpfs:
      - /tmp:size=32m,mode=1777
    mem_limit: 512m
    cpus: 0.25
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging: *default-logging

networks:
${networkDefinitions}

volumes:
${volumeDefinitions}
`;

fs.writeFileSync(output, compose, "utf8");
process.stdout.write(`Wrote ${path.relative(root, output)} with ${slots} browser slots.\n`);
