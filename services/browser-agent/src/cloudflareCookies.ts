import { DatabaseSync } from "node:sqlite";
import fsp from "node:fs/promises";
import path from "node:path";

export const CLOUDFLARE_COOKIE_MIGRATION_MARKER = ".remote-browser-cloudflare-cookies-v1";

const COOKIE_DATABASE_PATHS = [
  ["Default", "Cookies"],
  ["Default", "Network", "Cookies"],
];

export interface CloudflareCookieMigrationResult {
  skipped: boolean;
  removed: number;
  databases: number;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove Cloudflare cookies that were written by the old headless engine.
 *
 * Cloudflare can challenge a freshly switched Chrome profile while it still
 * has clearance/bot-management cookies from Playwright Chromium. Clearing only
 * these cookies (and only for Claude/Cloudflare hosts) keeps the rest of the
 * profile intact and lets a normal headed Chrome obtain fresh cookies.
 *
 * This is a one-time migration: the marker is stored in the profile and is
 * removed together with the profile on workspace reassignment.
 */
export async function clearLegacyCloudflareCookies(
  profileDir: string,
): Promise<CloudflareCookieMigrationResult> {
  const marker = path.join(profileDir, CLOUDFLARE_COOKIE_MIGRATION_MARKER);
  if (await pathExists(marker)) {
    return { skipped: true, removed: 0, databases: 0 };
  }

  let removed = 0;
  let databases = 0;
  for (const parts of COOKIE_DATABASE_PATHS) {
    const cookieDatabase = path.join(profileDir, ...parts);
    if (!(await pathExists(cookieDatabase))) continue;
    const database = new DatabaseSync(cookieDatabase);
    try {
      const result = database
        .prepare(
          `DELETE FROM cookies
           WHERE host_key IN (
             'claude.ai', '.claude.ai',
             'cloudflare.com', '.cloudflare.com',
             'challenges.cloudflare.com', '.challenges.cloudflare.com'
           )
           AND (
             name GLOB 'cf_*'
             OR name GLOB '__cf*'
             OR name GLOB '_cf*'
           )`,
        )
        .run();
      removed += Number(result.changes ?? 0);
      databases += 1;
    } finally {
      database.close();
    }
  }

  await fsp.writeFile(marker, "v1\n", { mode: 0o600 });
  return { skipped: false, removed, databases };
}
