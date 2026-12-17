import net from "node:net";

export class UrlRejectedError extends Error {
  readonly code = "invalid_url";

  constructor(message = "Недопустимый адрес") {
    super(message);
    this.name = "UrlRejectedError";
  }
}

function parseIpv4(host: string): number[] | null {
  if (!net.isIPv4(host)) return null;
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return null;
  }
  return octets as number[];
}

function expandIpv6(host: string): number[] | null {
  let input = host.toLowerCase();
  if (input.startsWith("[") && input.endsWith("]")) input = input.slice(1, -1);
  if (input.includes("%")) return null;
  const lastColon = input.lastIndexOf(":");
  if (lastColon !== -1 && input.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4(input.slice(lastColon + 1));
    if (!ipv4) return null;
    input =
      input.slice(0, lastColon + 1) +
      (((ipv4[0] as number) << 8) | (ipv4[1] as number)).toString(16) +
      ":" +
      (((ipv4[2] as number) << 8) | (ipv4[3] as number)).toString(16);
  }
  const doubleColon = input.indexOf("::");
  let head: string[];
  let tail: string[] = [];
  if (doubleColon === -1) {
    head = input.split(":");
    if (head.length !== 8) return null;
  } else {
    if (input.indexOf("::", doubleColon + 2) !== -1) return null;
    head = input.slice(0, doubleColon) ? input.slice(0, doubleColon).split(":") : [];
    tail = input.slice(doubleColon + 2) ? input.slice(doubleColon + 2).split(":") : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    head = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  }
  if (head.length !== 8) return null;
  const hextets: number[] = [];
  for (const group of head) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // "this" network
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT, includes some metadata endpoints
  if (a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local and cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(hextets: number[]): boolean {
  const allZeroExceptLast = hextets.slice(0, 7).every((value) => value === 0);
  if (allZeroExceptLast && hextets[7] === 1) return true; // ::1
  if (hextets.every((value) => value === 0)) return true; // ::
  if ((hextets[0]! & 0xfe00) === 0xfc00) return true; // unique local
  if ((hextets[0]! & 0xffc0) === 0xfe80) return true; // link-local
  if ((hextets[0]! & 0xff00) === 0xff00) return true; // multicast
  const isIpv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (isIpv4Mapped) {
    const ipv4 = [hextets[6]! >> 8, hextets[6]! & 0xff, hextets[7]! >> 8, hextets[7]! & 0xff];
    return isBlockedIpv4(ipv4);
  }
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, "");
  if (!host) return true;

  const ipv4 = parseIpv4(host);
  if (ipv4) return isBlockedIpv4(ipv4);
  if (net.isIPv6(host)) {
    const hextets = expandIpv6(host);
    return hextets ? isBlockedIpv6(hextets) : true;
  }

  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".home")
  ) {
    return true;
  }
  // Single-label hostnames are typically internal and are not valid public
  // website names. Literal IPs were handled above.
  if (!host.includes(".")) return true;
  return false;
}

export function normalizeNavigationUrl(raw: string): string {
  const input = raw.trim();
  if (!input || input.length > 4096) throw new UrlRejectedError();
  // Only treat "scheme://" as an absolute URL here. Inputs such as
  // "example.com:8080" are host:port pairs, not URL schemes.
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input);
  const candidate = hasScheme ? input : `https://${input}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new UrlRejectedError();
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UrlRejectedError();
  }
  if (!parsed.hostname || isBlockedHostname(parsed.hostname)) {
    throw new UrlRejectedError();
  }
  return parsed.toString();
}

export function isSafeDownloadFileName(name: string): boolean {
  return name.length > 0 && name.length <= 512 && !/[\u0000-\u001f\u007f]/.test(name);
}
