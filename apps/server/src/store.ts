import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Role = "admin" | "employee";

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
}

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
}

export interface FileRecord {
  id: string;
  user_id: string;
  name: string;
  size: number;
  mime: string;
  kind: "upload" | "download";
  created_at: string;
  expires_at: string;
  last_accessed_at: string | null;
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

const MIGRATIONS: string[] = [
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

  setUserRole(userId: string, role: Role): void {
    this.db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(role, nowIso(), userId);
  }

  setUserDisplayName(userId: string, displayName: string): void {
    this.db
      .prepare("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?")
      .run(displayName, nowIso(), userId);
  }

  setUserPreferences(userId: string, preferences: UserPreferences): void {
    this.db
      .prepare("UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(preferences), nowIso(), userId);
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
  }): string {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO auth_sessions
          (id, user_id, token_hash, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  // ---- Workspaces --------------------------------------------------------

  getWorkspaceByUserId(userId: string): WorkspaceRecord | undefined {
    return this.db.prepare("SELECT * FROM workspaces WHERE user_id = ?").get(userId) as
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

  listWorkspaces(): Array<WorkspaceRecord & { username: string; display_name: string }> {
    return this.db
      .prepare(
        `SELECT w.*, u.username, u.display_name
         FROM workspaces w JOIN users u ON u.id = w.user_id
         ORDER BY w.created_at ASC`,
      )
      .all() as unknown as Array<WorkspaceRecord & { username: string; display_name: string }>;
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
    createdAt: string;
    expiresAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO files (id, user_id, name, size, mime, kind, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.name,
        input.size,
        input.mime,
        input.kind,
        input.createdAt,
        input.expiresAt,
      );
  }

  getFileForUser(id: string, userId: string): FileRecord | undefined {
    return this.db.prepare("SELECT * FROM files WHERE id = ? AND user_id = ?").get(id, userId) as
      | FileRecord
      | undefined;
  }

  listFilesForUser(userId: string): FileRecord[] {
    return this.db
      .prepare("SELECT * FROM files WHERE user_id = ? ORDER BY created_at DESC")
      .all(userId) as unknown as FileRecord[];
  }

  sumFileBytesForUser(userId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE user_id = ?")
      .get(userId) as { total: number };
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
