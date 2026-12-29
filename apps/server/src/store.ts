import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Role = "admin" | "employee";
export type AuthMethod = "password" | "telegram";

export interface UserRecord {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  disabled: number;
  must_change_password: number;
  preferences_json: string;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  last_active_at: string | null;
  password_changed_at: string | null;
  telegram_user_id: string | null;
  telegram_username: string | null;
  telegram_login_enabled: number;
  telegram_linked_at: string | null;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  mustChangePassword: boolean;
  preferences: UserPreferences;
  createdAt: string;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
}

export interface UserPreferences {
  quality: "low" | "balanced" | "high";
}

export interface AuthSessionRecord {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  ip: string | null;
  user_agent: string | null;
  auth_method: AuthMethod;
}

export interface TelegramInviteRecord {
  id: string;
  user_id: string;
  code_hash: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

export type TelegramInviteClaimResult =
  | { ok: true; user: UserRecord }
  | {
      ok: false;
      reason: "invalid" | "already_linked" | "telegram_taken" | "not_employee" | "disabled";
    };

export interface AuthContext {
  session: AuthSessionRecord;
  user: UserRecord;
  csrfToken: string;
}

export interface WorkspaceRecord {
  id: string;
  user_id: string;
  slot_id: string;
  created_at: string;
  last_used_at: string;
  kind: "employee" | "preparation";
  lifecycle_status: "not_configured" | "ready" | "reauth_required";
  prepared_by: string | null;
  prepared_at: string | null;
  prepared_for_user_id: string | null;
}

export type WorkspaceLifecycleStatus = WorkspaceRecord["lifecycle_status"];

export interface FileRecord {
  id: string;
  user_id: string;
  name: string;
  size: number;
  mime: string;
  kind: "upload" | "download";
  scope: "private" | "shared";
  created_at: string;
  expires_at: string;
  last_accessed_at: string | null;
}

export interface SharedFileRecord extends FileRecord {
  owner_display_name: string;
  owner_username: string;
}

export interface ErrorRecord {
  id: number;
  created_at: string;
  source: string;
  code: string;
  message: string;
  severity: "warning" | "error";
  user_id: string | null;
  username: string | null;
}

export interface AuditRecord {
  id: number;
  created_at: string;
  actor_user_id: string | null;
  actor_username: string | null;
  action: string;
  target_user_id: string | null;
  target_username: string | null;
  ip: string | null;
  details: string | null;
}

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
    disabled INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    preferences_json TEXT NOT NULL DEFAULT '{"quality":"balanced"}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT,
    last_active_at TEXT,
    password_changed_at TEXT
  );

  CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);
  CREATE INDEX idx_auth_sessions_expires ON auth_sessions(expires_at);

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    slot_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  );

  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('upload', 'download')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_accessed_at TEXT
  );
  CREATE INDEX idx_files_user ON files(user_id);
  CREATE INDEX idx_files_expires ON files(expires_at);

  CREATE TABLE errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    source TEXT NOT NULL,
    code TEXT NOT NULL,
    message TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('warning', 'error')),
    user_id TEXT,
    username TEXT
  );
  CREATE INDEX idx_errors_created ON errors(created_at);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    actor_user_id TEXT,
    actor_username TEXT,
    action TEXT NOT NULL,
    target_user_id TEXT,
    target_username TEXT,
    ip TEXT,
    details TEXT
  );
  CREATE INDEX idx_audit_created ON audit_log(created_at);

  CREATE TABLE traffic_usage (
    day TEXT PRIMARY KEY,
    bytes_out INTEGER NOT NULL DEFAULT 0,
    bytes_in INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE users ADD COLUMN telegram_user_id TEXT;
  ALTER TABLE users ADD COLUMN telegram_username TEXT;
  ALTER TABLE users ADD COLUMN telegram_login_enabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN telegram_linked_at TEXT;
  CREATE UNIQUE INDEX idx_users_telegram_user_id ON users(telegram_user_id);

  ALTER TABLE auth_sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password';

  CREATE TABLE magic_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX idx_magic_links_user ON magic_links(user_id);
  CREATE INDEX idx_magic_links_expires ON magic_links(expires_at);

  CREATE TABLE telegram_invites (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX idx_telegram_invites_user ON telegram_invites(user_id);
  CREATE INDEX idx_telegram_invites_expires ON telegram_invites(expires_at);
  `,
  `
  ALTER TABLE files ADD COLUMN scope TEXT NOT NULL DEFAULT 'private'
    CHECK (scope IN ('private', 'shared'));
  CREATE INDEX idx_files_scope ON files(scope);
  `,
  `
  CREATE TABLE workspaces_new (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'employee' CHECK (kind IN ('employee', 'preparation')),
    lifecycle_status TEXT NOT NULL DEFAULT 'not_configured'
      CHECK (lifecycle_status IN ('not_configured', 'ready', 'reauth_required')),
    prepared_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    prepared_at TEXT,
    prepared_for_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
  );
  INSERT INTO workspaces_new
    (id, user_id, slot_id, created_at, last_used_at, kind, lifecycle_status)
  SELECT id, user_id, slot_id, created_at, last_used_at, 'employee', 'ready'
  FROM workspaces;
  DROP TABLE workspaces;
  ALTER TABLE workspaces_new RENAME TO workspaces;
  CREATE UNIQUE INDEX idx_workspaces_employee_user
    ON workspaces(user_id) WHERE kind = 'employee';
  CREATE UNIQUE INDEX idx_workspaces_preparation_target
    ON workspaces(prepared_for_user_id)
    WHERE kind = 'preparation' AND prepared_for_user_id IS NOT NULL;
  CREATE INDEX idx_workspaces_kind ON workspaces(kind);
  CREATE INDEX idx_workspaces_prepared_for
    ON workspaces(prepared_for_user_id) WHERE prepared_for_user_id IS NOT NULL;
  `,
];

function nowIso(): string {
  return new Date().toISOString();
}

export function parsePreferences(json: string | null | undefined): UserPreferences {
  try {
    const value = JSON.parse(json ?? "") as Partial<UserPreferences>;
    if (value.quality === "low" || value.quality === "balanced" || value.quality === "high") {
      return { quality: value.quality };
    }
  } catch {
    // Fall through to defaults.
  }
  return { quality: "balanced" };
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    disabled: user.disabled === 1,
    mustChangePassword: user.must_change_password === 1,
    preferences: parsePreferences(user.preferences_json),
    createdAt: user.created_at,
    lastLoginAt: user.last_login_at,
    lastActiveAt: user.last_active_at,
  };
}

export function toPublicUserForSession(
  user: UserRecord,
  session: Pick<AuthSessionRecord, "auth_method">,
): PublicUser {
  const result = toPublicUser(user);
  if (session.auth_method === "telegram" && (user.role === "employee" ||
      (user.telegram_user_id !== null && user.telegram_login_enabled === 1))) {
    // The flag still applies on password login, including after promotion.
    // Preserve the initial password setup for a server-configured admin.
    result.mustChangePassword = false;
  }
  return result;
}

function toIsoString(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}

export class Store {
  readonly db: DatabaseSync;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    let version = Number(row?.user_version ?? 0);
    while (version < MIGRATIONS.length) {
      const migration = MIGRATIONS[version];
      if (!migration) break;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(migration);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      version += 1;
    }
  }

  close(): void {
    this.db.close();
  }

  vacuumInto(targetPath: string): void {
    const escaped = targetPath.replaceAll("'", "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ---- Users -------------------------------------------------------------

  countUsers(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
    return Number(row.count);
  }

  countActiveAdmins(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled = 0")
      .get() as { count: number };
    return Number(row.count);
  }

  findUserById(id: string): UserRecord | undefined {
    return this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRecord | undefined;
  }

  findUserByUsername(username: string): UserRecord | undefined {
    return this.db
      .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
      .get(username) as UserRecord | undefined;
  }

  findUserByTelegramId(telegramUserId: string): UserRecord | undefined {
    return this.db
      .prepare("SELECT * FROM users WHERE telegram_user_id = ?")
      .get(telegramUserId) as UserRecord | undefined;
  }

  listUsers(): UserRecord[] {
    return this.db
      .prepare("SELECT * FROM users ORDER BY created_at ASC, username COLLATE NOCASE ASC")
      .all() as unknown as UserRecord[];
  }

  createUser(input: {
    username: string;
    displayName: string;
    passwordHash: string;
    role: Role;
    mustChangePassword: boolean;
  }): UserRecord {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO users
          (id, username, display_name, password_hash, role, disabled, must_change_password, preferences_json, created_at, updated_at, password_changed_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, '{"quality":"balanced"}', ?, ?, ?)`,
      )
      .run(
        id,
        input.username,
        input.displayName,
        input.passwordHash,
        input.role,
        input.mustChangePassword ? 1 : 0,
        now,
        now,
        now,
      );
    const user = this.findUserById(id);
    if (!user) throw new Error("Не удалось создать пользователя");
    return user;
  }

  updateUserPassword(userId: string, passwordHash: string, mustChange: boolean): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE users
         SET password_hash = ?, must_change_password = ?, password_changed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(passwordHash, mustChange ? 1 : 0, now, now, userId);
  }

  setUserDisabled(userId: string, disabled: boolean): void {
    this.db
      .prepare("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?")
      .run(disabled ? 1 : 0, nowIso(), userId);
  }

  updateUserAccess(userId: string, next: {
    displayName: string;
    role: Role;
    disabled: boolean;
    telegramLoginEnabled: boolean;
    revokeSessions: boolean;
  }): void {
    // A cookie or link issued before promotion must never acquire admin rights,
    // even if the process stops between updating the role and revoking access.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (next.revokeSessions) {
        this.revokeAllUserSessions(userId);
        this.revokeMagicLinksForUser(userId);
        this.revokeTelegramInvitesForUser(userId);
      }
      this.db.prepare(`UPDATE users SET display_name = ?, role = ?, disabled = ?,
        telegram_login_enabled = ?, updated_at = ? WHERE id = ?`)
        .run(next.displayName, next.role, Number(next.disabled), Number(next.telegramLoginEnabled), nowIso(), userId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setUserPreferences(userId: string, preferences: UserPreferences): void {
    this.db
      .prepare("UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(preferences), nowIso(), userId);
  }

  setTelegramUsername(userId: string, username: string | null): void {
    this.db
      .prepare("UPDATE users SET telegram_username = ?, updated_at = ? WHERE id = ?")
      .run(username, nowIso(), userId);
  }

  setTelegramLoginEnabled(userId: string, enabled: boolean): void {
    this.db
      .prepare("UPDATE users SET telegram_login_enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, nowIso(), userId);
  }

  clearTelegramBinding(userId: string): void {
    this.db
      .prepare(
        `UPDATE users
         SET telegram_user_id = NULL,
             telegram_username = NULL,
             telegram_login_enabled = 0,
             telegram_linked_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nowIso(), userId);
  }

  recordLogin(userId: string): void {
    const now = nowIso();
    this.db
      .prepare("UPDATE users SET last_login_at = ?, last_active_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, now, userId);
  }

  touchUserActivity(userId: string): void {
    this.db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(nowIso(), userId);
  }

  // ---- Authentication sessions -------------------------------------------

  createAuthSession(input: {
    userId: string;
    tokenHash: string;
    csrfToken: string;
    expiresAt: string;
    ip: string | null;
    userAgent: string | null;
    authMethod?: AuthMethod;
  }): string {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO auth_sessions
          (id, user_id, token_hash, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent, auth_method)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.tokenHash,
        input.csrfToken,
        now,
        now,
        input.expiresAt,
        input.ip,
        input.userAgent,
        input.authMethod ?? "password",
      );
    return id;
  }

  findAuthSessionByTokenHash(tokenHash: string): (AuthSessionRecord & { user: UserRecord }) | undefined {
    const session = this.db
      .prepare("SELECT * FROM auth_sessions WHERE token_hash = ?")
      .get(tokenHash) as AuthSessionRecord | undefined;
    if (!session) return undefined;
    const user = this.findUserById(session.user_id);
    if (!user) return undefined;
    return { ...session, user };
  }

  findAuthSessionById(id: string): (AuthSessionRecord & { user: UserRecord }) | undefined {
    const session = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(id) as
      | AuthSessionRecord
      | undefined;
    if (!session) return undefined;
    const user = this.findUserById(session.user_id);
    if (!user) return undefined;
    return { ...session, user };
  }

  touchAuthSession(sessionId: string): void {
    this.db.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?").run(nowIso(), sessionId);
  }

  revokeAuthSession(sessionId: string): void {
    this.db
      .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(nowIso(), sessionId);
  }

  revokeAllUserSessions(userId: string): void {
    this.db
      .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(nowIso(), userId);
  }

  revokeOtherUserSessions(userId: string, keepSessionId: string): void {
    this.db
      .prepare(
        "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userId, keepSessionId);
  }

  deleteExpiredAuthSessions(now: string): number {
    const result = this.db
      .prepare("DELETE FROM auth_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL")
      .run(now);
    return Number(result.changes);
  }

  listActiveAuthSessions(): Array<AuthSessionRecord & { username: string; display_name: string }> {
    return this.db
      .prepare(
        `SELECT s.*, u.username, u.display_name
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ?
         ORDER BY s.last_seen_at DESC`,
      )
      .all(nowIso()) as unknown as Array<
      AuthSessionRecord & { username: string; display_name: string }
    >;
  }

  // ---- Telegram binding, magic links and one-time invitations -------------

  createMagicLink(userId: string, tokenHash: string, expiresAt: string): string {
    const id = randomUUID();
    const now = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE magic_links SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now, userId);
      this.db
        .prepare(
          "INSERT INTO magic_links (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, userId, tokenHash, now, expiresAt);
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  consumeMagicLink(tokenHash: string, now = nowIso()): { userId: string; expiresAt: string } | undefined {
    const row = this.db
      .prepare(
        `UPDATE magic_links SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         RETURNING user_id, expires_at`,
      )
      .get(now, tokenHash, now) as { user_id: string; expires_at: string } | undefined;
    if (!row) return undefined;
    return { userId: row.user_id, expiresAt: row.expires_at };
  }

  // If admission fails (including an exhausted seat limit) the same unexpired
  // token can be tried again. No additional auth session is created.
  redeemMagicLink<T>(tokenHash: string, admit: (user: UserRecord | undefined) => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const record = this.consumeMagicLink(tokenHash);
      const result = admit(record ? this.findUserById(record.userId) : undefined);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  revokeMagicLinksForUser(userId: string): number {
    const result = this.db
      .prepare(
        "UPDATE magic_links SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
      )
      .run(nowIso(), userId);
    return Number(result.changes);
  }

  deleteExpiredMagicLinks(now = nowIso()): number {
    const result = this.db
      .prepare("DELETE FROM magic_links WHERE expires_at <= ? OR used_at IS NOT NULL OR revoked_at IS NOT NULL")
      .run(now);
    return Number(result.changes);
  }

  createTelegramInvite(userId: string, codeHash: string, expiresAt: string): string {
    const id = randomUUID();
    const now = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE telegram_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now, userId);
      this.db
        .prepare(
          "INSERT INTO telegram_invites (id, user_id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, userId, codeHash, now, expiresAt);
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  revokeTelegramInvitesForUser(userId: string): number {
    const result = this.db
      .prepare(
        "UPDATE telegram_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
      )
      .run(nowIso(), userId);
    return Number(result.changes);
  }

  listActiveTelegramInvites(): Array<{ user_id: string; expires_at: string }> {
    return this.db
      .prepare(
        `SELECT user_id, expires_at FROM telegram_invites
         WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(nowIso()) as unknown as Array<{ user_id: string; expires_at: string }>;
  }

  claimTelegramInvite(input: {
    codeHash: string;
    telegramUserId: string;
    telegramUsername: string | null;
  }): TelegramInviteClaimResult {
    const now = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const invite = this.db
        .prepare("SELECT * FROM telegram_invites WHERE code_hash = ?")
        .get(input.codeHash) as TelegramInviteRecord | undefined;
      if (
        !invite ||
        invite.used_at !== null ||
        invite.revoked_at !== null ||
        invite.expires_at <= now
      ) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "invalid" };
      }
      const user = this.findUserById(invite.user_id);
      if (!user) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "invalid" };
      }
      if (user.disabled === 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "disabled" };
      }
      if (user.role !== "employee") {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_employee" };
      }
      if (user.telegram_user_id !== null) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "already_linked" };
      }
      const existing = this.findUserByTelegramId(input.telegramUserId);
      if (existing && existing.id !== user.id) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "telegram_taken" };
      }
      const consumed = this.db
        .prepare(
          "UPDATE telegram_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now, invite.id);
      if (Number(consumed.changes) !== 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "invalid" };
      }
      this.db
        .prepare(
          `UPDATE users
           SET telegram_user_id = ?,
               telegram_username = ?,
               telegram_linked_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(input.telegramUserId, input.telegramUsername, now, now, user.id);
      this.db
        .prepare(
          "UPDATE telegram_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now, user.id);
      this.db.exec("COMMIT");
      const updated = this.findUserById(user.id);
      if (!updated) throw new Error("Не удалось привязать Telegram");
      return { ok: true, user: updated };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Transaction may already be rolled back by SQLite on a constraint error.
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("UNIQUE") && message.includes("telegram_user_id")) {
        return { ok: false, reason: "telegram_taken" };
      }
      throw error;
    }
  }

  deleteExpiredTelegramInvites(now = nowIso()): number {
    const result = this.db
      .prepare(
        "DELETE FROM telegram_invites WHERE expires_at <= ? OR used_at IS NOT NULL OR revoked_at IS NOT NULL",
      )
      .run(now);
    return Number(result.changes);
  }

  // ---- Workspaces --------------------------------------------------------

  getWorkspaceByUserId(userId: string): WorkspaceRecord | undefined {
    return this.db
      .prepare("SELECT * FROM workspaces WHERE user_id = ? AND kind = 'employee'")
      .get(userId) as
      | WorkspaceRecord
      | undefined;
  }

  getWorkspaceById(id: string): WorkspaceRecord | undefined {
    return this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | WorkspaceRecord
      | undefined;
  }

  getWorkspaceBySlot(slotId: string): WorkspaceRecord | undefined {
    return this.db.prepare("SELECT * FROM workspaces WHERE slot_id = ?").get(slotId) as
      | WorkspaceRecord
      | undefined;
  }

  listWorkspaces(
    kind?: "employee" | "preparation",
  ): Array<WorkspaceRecord & { username: string; display_name: string }> {
    const where = kind ? "WHERE w.kind = ?" : "";
    const statement = this.db.prepare(
      `SELECT w.*, u.username, u.display_name
       FROM workspaces w JOIN users u ON u.id = w.user_id
       ${where}
       ORDER BY w.created_at ASC`,
    );
    const rows = kind ? statement.all(kind) : statement.all();
    return rows as unknown as Array<WorkspaceRecord & { username: string; display_name: string }>;
  }

  getPreparationForTarget(targetUserId: string): WorkspaceRecord | undefined {
    return this.db
      .prepare("SELECT * FROM workspaces WHERE kind = 'preparation' AND prepared_for_user_id = ?")
      .get(targetUserId) as WorkspaceRecord | undefined;
  }

  createWorkspace(userId: string, slotId: string): WorkspaceRecord {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .prepare("INSERT INTO workspaces (id, user_id, slot_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, userId, slotId, now, now);
    const workspace = this.getWorkspaceById(id);
    if (!workspace) throw new Error("Не удалось создать рабочее пространство");
    return workspace;
  }

  createPreparationWorkspace(
    adminUserId: string,
    targetUserId: string,
    slotIds: string[],
  ): WorkspaceRecord | null {
    const now = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getPreparationForTarget(targetUserId);
      if (existing) {
        this.db.exec("COMMIT");
        return existing;
      }
      const occupied = new Set(
        (this.db.prepare("SELECT slot_id FROM workspaces").all() as Array<{ slot_id: string }>).map(
          (row) => row.slot_id,
        ),
      );
      const slotId = slotIds.find((candidate) => !occupied.has(candidate));
      if (!slotId) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO workspaces
            (id, user_id, slot_id, created_at, last_used_at, kind, lifecycle_status, prepared_by, prepared_for_user_id)
           VALUES (?, ?, ?, ?, ?, 'preparation', 'not_configured', ?, ?)`,
        )
        .run(id, adminUserId, slotId, now, now, adminUserId, targetUserId);
      this.db.exec("COMMIT");
      const workspace = this.getWorkspaceById(id);
      if (!workspace) throw new Error("Не удалось создать место подготовки");
      return workspace;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already have been rolled back.
      }
      throw error;
    }
  }

  convertPreparationToEmployee(
    workspaceId: string,
    targetUserId: string,
    actorUserId: string,
  ): WorkspaceRecord | undefined {
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE workspaces
         SET kind = 'employee',
             user_id = ?,
             lifecycle_status = 'ready',
             prepared_by = ?,
             prepared_at = ?,
             prepared_for_user_id = ?
         WHERE id = ? AND kind = 'preparation' AND prepared_for_user_id = ?`,
      )
      .run(targetUserId, actorUserId, now, targetUserId, workspaceId, targetUserId);
    if (Number(result.changes) !== 1) return undefined;
    return this.getWorkspaceById(workspaceId);
  }

  setWorkspaceLifecycleStatus(
    workspaceId: string,
    status: "ready" | "reauth_required",
  ): WorkspaceRecord | undefined {
    this.db
      .prepare(
        "UPDATE workspaces SET lifecycle_status = ? WHERE id = ? AND kind = 'employee'",
      )
      .run(status, workspaceId);
    return this.getWorkspaceById(workspaceId);
  }

  markWorkspaceReadyIfNotConfigured(workspaceId: string): void {
    this.db
      .prepare(
        "UPDATE workspaces SET lifecycle_status = 'ready' WHERE id = ? AND kind = 'employee' AND lifecycle_status = 'not_configured'",
      )
      .run(workspaceId);
  }

  touchWorkspace(workspaceId: string): void {
    this.db.prepare("UPDATE workspaces SET last_used_at = ? WHERE id = ?").run(nowIso(), workspaceId);
  }

  deleteWorkspaceById(workspaceId: string): void {
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);
  }

  deleteWorkspaceByUserId(userId: string): void {
    this.db.prepare("DELETE FROM workspaces WHERE user_id = ?").run(userId);
  }

  // ---- Files -------------------------------------------------------------

  insertFile(input: {
    id: string;
    userId: string;
    name: string;
    size: number;
    mime: string;
    kind: "upload" | "download";
    scope?: "private" | "shared";
    createdAt: string;
    expiresAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO files (id, user_id, name, size, mime, kind, scope, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.name,
        input.size,
        input.mime,
        input.kind,
        input.scope ?? "private",
        input.createdAt,
        input.expiresAt,
      );
  }

  getFileForUser(id: string, userId: string): FileRecord | undefined {
    return this.db
      .prepare("SELECT * FROM files WHERE id = ? AND user_id = ? AND scope = 'private'")
      .get(id, userId) as
      | FileRecord
      | undefined;
  }

  listFilesForUser(userId: string): FileRecord[] {
    return this.db
      .prepare("SELECT * FROM files WHERE user_id = ? AND scope = 'private' ORDER BY created_at DESC")
      .all(userId) as unknown as FileRecord[];
  }

  sumFileBytesForUser(userId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE user_id = ? AND scope = 'private'",
      )
      .get(userId) as { total: number };
    return Number(row.total);
  }

  listSharedFiles(): SharedFileRecord[] {
    return this.db
      .prepare(
        `SELECT f.*, u.display_name AS owner_display_name, u.username AS owner_username
         FROM files f JOIN users u ON u.id = f.user_id
         WHERE f.scope = 'shared'
         ORDER BY f.created_at DESC`,
      )
      .all() as unknown as SharedFileRecord[];
  }

  getSharedFile(id: string): SharedFileRecord | undefined {
    return this.db
      .prepare(
        `SELECT f.*, u.display_name AS owner_display_name, u.username AS owner_username
         FROM files f JOIN users u ON u.id = f.user_id
         WHERE f.id = ? AND f.scope = 'shared'`,
      )
      .get(id) as SharedFileRecord | undefined;
  }

  sumSharedFileBytes(): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE scope = 'shared'")
      .get() as { total: number };
    return Number(row.total);
  }

  countFiles(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM files").get() as { count: number };
    return Number(row.count);
  }

  totalFileBytes(): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM files").get() as {
      total: number;
    };
    return Number(row.total);
  }

  deleteFile(id: string): void {
    this.db.prepare("DELETE FROM files WHERE id = ?").run(id);
  }

  listExpiredFiles(now: string): FileRecord[] {
    return this.db.prepare("SELECT * FROM files WHERE expires_at <= ?").all(now) as unknown as FileRecord[];
  }

  touchFileAccess(id: string): void {
    this.db.prepare("UPDATE files SET last_accessed_at = ? WHERE id = ?").run(nowIso(), id);
  }

  // ---- Errors and audit --------------------------------------------------

  addError(input: {
    source: string;
    code: string;
    message: string;
    severity?: "warning" | "error";
    userId?: string | null;
    username?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO errors (created_at, source, code, message, severity, user_id, username)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(),
        input.source,
        input.code,
        input.message,
        input.severity ?? "error",
        input.userId ?? null,
        input.username ?? null,
      );
  }

  listErrors(limit = 100): ErrorRecord[] {
    return this.db
      .prepare("SELECT * FROM errors ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(limit) as unknown as ErrorRecord[];
  }

  clearErrors(): number {
    const result = this.db.prepare("DELETE FROM errors").run();
    return Number(result.changes);
  }

  audit(input: {
    actorUserId?: string | null;
    actorUsername?: string | null;
    action: string;
    targetUserId?: string | null;
    targetUsername?: string | null;
    ip?: string | null;
    details?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_log
          (created_at, actor_user_id, actor_username, action, target_user_id, target_username, ip, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(),
        input.actorUserId ?? null,
        input.actorUsername ?? null,
        input.action,
        input.targetUserId ?? null,
        input.targetUsername ?? null,
        input.ip ?? null,
        input.details ? JSON.stringify(input.details) : null,
      );
  }

  listAudit(limit = 100): AuditRecord[] {
    return this.db
      .prepare(
        `SELECT id, created_at, actor_user_id, actor_username, action,
                target_user_id, target_username, ip, details
         FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as unknown as AuditRecord[];
  }

  addTraffic(day: string, direction: "in" | "out", bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const column = direction === "out" ? "bytes_out" : "bytes_in";
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO traffic_usage (day, ${column}, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET ${column} = ${column} + excluded.${column}, updated_at = excluded.updated_at`,
      )
      .run(day, Math.trunc(bytes), now);
  }

  getTrafficForDay(day: string): { bytes_out: number; bytes_in: number } {
    const row = this.db
      .prepare("SELECT bytes_out, bytes_in FROM traffic_usage WHERE day = ?")
      .get(day) as { bytes_out: number; bytes_in: number } | undefined;
    return row ?? { bytes_out: 0, bytes_in: 0 };
  }

  getTrafficForMonth(monthPrefix: string): { bytes_out: number; bytes_in: number } {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(bytes_out), 0) AS bytes_out, COALESCE(SUM(bytes_in), 0) AS bytes_in FROM traffic_usage WHERE day LIKE ?",
      )
      .get(`${monthPrefix}%`) as { bytes_out: number; bytes_in: number };
    return {
      bytes_out: Number(row.bytes_out ?? 0),
      bytes_in: Number(row.bytes_in ?? 0),
    };
  }

  isoNow(): string {
    return nowIso();
  }

  toStringValue(value: unknown): string {
    return toIsoString(value);
  }
}
