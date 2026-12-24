import fsp from "node:fs/promises";

export const MAX_PERSISTED_TABS = 30;

export interface PersistedTabSession {
  tabs: Array<{ url: string }>;
  activeIndex: number;
  updatedAt: string;
}

export function isRestorableTabUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Cloudflare challenges a direct navigation to Claude's /login page on the
 * migrated headed-Chrome profile. Restoring a tab that was left on /login
 * therefore brings the challenge back on every launch. Start that tab at the
 * origin root instead; root redirects back to /login after Cloudflare has set
 * clearance. For other sites, apply only when the tab is on the workspace's
 * own start-URL origin.
 */
export function normalizeStartupTabUrl(value: string, startUrl?: string): string {
  try {
    const url = new URL(value);
    if (url.pathname !== "/login") return value;
    const isClaude = url.hostname === "claude.ai" || url.hostname === "www.claude.ai";
    if (isClaude) {
      return `${url.origin}/`;
    }
    if (startUrl) {
      const start = new URL(startUrl);
      if (start.hostname === url.hostname) {
        start.hash = "";
        return start.toString();
      }
    }
  } catch {
    // Not a URL; keep the original value so the normal validation path decides.
  }
  return value;
}

export function buildTabSession(
  tabs: Array<{ url: string }>,
  activeIndex: number,
): PersistedTabSession | null {
  const restorable = tabs
    .map((tab, index) => ({ url: tab.url, index }))
    .filter((tab) => isRestorableTabUrl(tab.url))
    .slice(0, MAX_PERSISTED_TABS);
  if (restorable.length === 0) return null;
  const active = restorable.findIndex((tab) => tab.index === activeIndex);
  return {
    tabs: restorable.map((tab) => ({ url: tab.url })),
    activeIndex: active >= 0 ? active : 0,
    updatedAt: new Date().toISOString(),
  };
}

export async function readTabSession(filePath: string): Promise<PersistedTabSession | null> {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedTabSession>;
    if (!Array.isArray(parsed.tabs)) return null;
    const urls = parsed.tabs
      .map((tab) => (typeof tab?.url === "string" ? tab.url : ""))
      .filter(isRestorableTabUrl)
      .slice(0, MAX_PERSISTED_TABS);
    if (urls.length === 0) return null;
    const activeIndex =
      typeof parsed.activeIndex === "number" && Number.isInteger(parsed.activeIndex)
        ? Math.max(0, Math.min(parsed.activeIndex, urls.length - 1))
        : 0;
    return {
      tabs: urls.map((url) => ({ url })),
      activeIndex,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export async function writeTabSession(
  filePath: string,
  session: PersistedTabSession | null,
): Promise<void> {
  if (session === null) {
    await fsp.rm(filePath, { force: true }).catch(() => undefined);
    return;
  }
  const temporary = `${filePath}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(session), { mode: 0o600 });
  await fsp.rename(temporary, filePath);
}
