// Derive a disposable three-seat stack from the single-browser E2E definition.
// Emit to a file at repo root. Never points at the production volumes or bot.
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
const source = readFileSync("docker-compose.e2e.yml", "utf8");
const first = source.indexOf("  browser-1:");
const last = source.indexOf("\n  egress-proxy:") + 1;
const indices = [1,2,3];
const agents = indices.map(i => {
  const key = name => createHmac("sha256", 'e2e-' + name + '-secret-0123456789abcdef')
    .update((name==='internal-api'?'agent-internal':name) + ':slot-' + i).digest("hex");
  return source.slice(first, last)
    .replaceAll("browser-1", "browser-" + i).replaceAll("slot-1", "slot-" + i)
    .replaceAll("ctl-1", "ctl-" + i).replaceAll("egress-1", "egress-" + i)
    .replaceAll("e2e-profile", "e2e-profile-" + i)
    .replace(/AGENT_SHARED_SECRET: ".*"/, 'AGENT_SHARED_SECRET: "' + key("agent-shared") + '"')
    .replace(/INTERNAL_API_SECRET: ".*"/, 'INTERNAL_API_SECRET: "' + key("internal-api") + '"')
    .replace('      AGENT_PORT:', `      WEBRTC_UDP_PORT: "${42000+i}"
      WEBRTC_PUBLIC_IP: \${WEBRTC_PUBLIC_IP:?set WEBRTC_PUBLIC_IP}
      WEBRTC_DEFAULT_FPS: \${WEBRTC_DEFAULT_FPS:-18}
      WEBRTC_DEFAULT_BITRATE_KBPS: \${WEBRTC_DEFAULT_BITRATE_KBPS:-1800}
      WEBRTC_ADAPTIVE_QUALITY: \${WEBRTC_ADAPTIVE_QUALITY:-true}
      WEBRTC_XSHM: \${WEBRTC_XSHM:-false}
      WEBRTC_TEXT_REFRESH: \${WEBRTC_TEXT_REFRESH:-false}
      AGENT_PORT:`)
    .replace('mem_limit: 1g', 'mem_limit: ${BROWSER_MEMORY:-1g}')
    .replace('cpus: 0.75', 'cpus: ${BROWSER_CPUS:-1.5}\n    cpu_shares: 768');
});
const app = source.slice(0, first)
  .replace("name: remote-browser-e2e", "name: rb-media-test")
  .replace(/      BROWSER_SLOTS: .*/, `      BROWSER_SLOTS: "${indices.map(i => 'slot-'+i+'=ws://browser-'+i+':7001').join(',')}"
      MAX_ACTIVE_WORKSPACES: "3"
      STREAM_TRANSPORT: \${STREAM_TRANSPORT:-webrtc}
      TURN_URLS: \${TURN_URLS:-}
      TURN_SECRET: \${TURN_SECRET:-}
      WEBRTC_RELAY_ONLY: \${WEBRTC_RELAY_ONLY:-false}`)
  .replace("      - ctl-1", indices.map(i => "      - ctl-" + i).join("\n"))
  .replace('      - "127.0.0.1:3100:3000"', `      - "127.0.0.1:3100:3000"
      - "\${MEDIA_BIND_IP:-127.0.0.1}:42001-42003:42001-42003/udp"`);
const rest = source.slice(last)
  .replace("      - egress-1", indices.map(i => "      - egress-" + i).join("\n"))
  .replace(/  ctl-1:\n    internal: true[\s\S]*$/, indices.map(i => `  ctl-${i}:
    internal: true
  egress-${i}:
    internal: true`).join("\n") + "\nvolumes:\n  e2e-data: {}\n" +
    indices.map(i => "  e2e-profile-" + i + ": {}\n").join(""));
process.stdout.write((app + agents.join("") + rest)
  .replaceAll(":e2e\n", ":rtc-test\n")
  .replaceAll("BROWSER_ENGINE:-chromium", "BROWSER_ENGINE:-chrome-headed"));
