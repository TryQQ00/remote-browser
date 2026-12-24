import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  clearLegacyCloudflareCookies,
  CLOUDFLARE_COOKIE_MIGRATION_MARKER,
} from "../src/cloudflareCookies.js";

describe("headed Chrome Cloudflare cookie migration", () => {
  test("removes only legacy Cloudflare cookies and runs once per profile", async () => {
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-cf-cookies-"));
    const cookieDb = path.join(profileDir, "Default", "Cookies");
    const networkCookieDb = path.join(profileDir, "Default", "Network", "Cookies");
    try {
      await fsp.mkdir(path.dirname(cookieDb), { recursive: true });
      for (const databasePath of [cookieDb, networkCookieDb]) {
        await fsp.mkdir(path.dirname(databasePath), { recursive: true });
        const database = new DatabaseSync(databasePath);
        database.exec("CREATE TABLE cookies (host_key TEXT, name TEXT)");
        const insert = database.prepare("INSERT INTO cookies (host_key, name) VALUES (?, ?)");
        insert.run(".claude.ai", "cf_clearance");
        insert.run(".claude.ai", "__cf_bm");
        insert.run("claude.ai", "cf_chl_rc_ni");
        insert.run(".claude.ai", "_cfuvid");
        insert.run(".cloudflare.com", "cf_clearance");
        insert.run(".claude.ai", "sessionKey");
        insert.run(".claude.ai", "__Host-google-waits");
        insert.run(".example.com", "cf_clearance");
        database.close();
      }

      const result = await clearLegacyCloudflareCookies(profileDir);
      assert.equal(result.skipped, false);
      assert.equal(result.databases, 2);
      assert.equal(result.removed, 10);

      for (const databasePath of [cookieDb, networkCookieDb]) {
        const database = new DatabaseSync(databasePath);
        const rows = database
          .prepare("SELECT host_key, name FROM cookies ORDER BY host_key, name")
          .all() as Array<{ host_key: string; name: string }>;
        database.close();
        assert.deepEqual(
          rows.map((row) => `${row.host_key} ${row.name}`),
          [
            ".claude.ai __Host-google-waits",
            ".claude.ai sessionKey",
            ".example.com cf_clearance",
          ],
        );
      }
      await fsp.access(path.join(profileDir, CLOUDFLARE_COOKIE_MIGRATION_MARKER));

      const database = new DatabaseSync(cookieDb);
      database.prepare("INSERT INTO cookies (host_key, name) VALUES (?, ?)").run(
        ".claude.ai",
        "cf_clearance",
      );
      database.close();
      const second = await clearLegacyCloudflareCookies(profileDir);
      assert.equal(second.skipped, true);
      assert.equal(second.removed, 0);
      const check = new DatabaseSync(cookieDb);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS count FROM cookies WHERE name = 'cf_clearance' AND host_key = '.claude.ai'",
        )
        .get() as { count: number };
      check.close();
      assert.equal(remaining.count, 1);
    } finally {
      await fsp.rm(profileDir, { recursive: true, force: true });
    }
  });
});
