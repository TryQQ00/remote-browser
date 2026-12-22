import { randomInt } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { generateOpaqueToken } from "./security.js";

const ARGON_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 256;

let dummyHashCache: string | null = null;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

export async function getDummyHash(): Promise<string> {
  if (!dummyHashCache) {
    dummyHashCache = await hashPassword("not-a-real-password-that-is-long-enough");
  }
  return dummyHashCache;
}

export function validatePassword(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Пароль должен быть не короче ${PASSWORD_MIN_LENGTH} символов`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Пароль должен быть не длиннее ${PASSWORD_MAX_LENGTH} символов`;
  }
  const categories = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;
  if (categories < 3) {
    return "Пароль должен содержать минимум три из четырёх групп: строчные, заглавные буквы, цифры, символы";
  }
  return null;
}

const PASSWORD_ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%*-_=+";

export function generateTemporaryPassword(length = 18): string {
  const required = [
    "abcdefghijkmnopqrstuvwxyz",
    "ABCDEFGHJKLMNPQRSTUVWXYZ",
    "23456789",
    "!@#$%*-_=+",
  ];
  const characters: string[] = [];
  for (const group of required) {
    characters.push(group[randomInt(group.length)] ?? "a");
  }
  while (characters.length < length) {
    characters.push(PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)] ?? "a");
  }
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    const temporary = characters[index] as string;
    characters[index] = characters[swapIndex] as string;
    characters[swapIndex] = temporary;
  }
  return characters.join("");
}

export interface LoginRateLimitResult {
  blocked: boolean;
  retryAfterSeconds: number;
}

interface Bucket {
  failures: number[];
  lockedUntil: number;
}

export class LoginRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(
    private readonly windowMs: number,
    private readonly userMaxFailures: number,
    private readonly ipMaxFailures: number,
    private readonly lockMs: number,
  ) {}

  check(ip: string, username: string): LoginRateLimitResult {
    this.sweep();
    const now = Date.now();
    let retryAfterSeconds = 0;
    for (const key of [this.userKey(username), this.ipKey(ip)]) {
      const bucket = this.buckets.get(key);
      if (bucket && bucket.lockedUntil > now) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.ceil((bucket.lockedUntil - now) / 1000),
        );
      }
    }
    return { blocked: retryAfterSeconds > 0, retryAfterSeconds };
  }

  recordFailure(ip: string, username: string): void {
    this.record(this.userKey(username), this.userMaxFailures);
    this.record(this.ipKey(ip), this.ipMaxFailures);
  }

  recordSuccess(ip: string, username: string): void {
    // A successful login clears the per-account counter, but not the shared IP
    // counter. This keeps credential-stuffing limits meaningful.
    this.buckets.delete(this.userKey(username));
    void ip;
  }

  private record(key: string, maxFailures: number): void {
    const now = Date.now();
    const bucket = this.buckets.get(key) ?? { failures: [], lockedUntil: 0 };
    bucket.failures = bucket.failures.filter((timestamp) => now - timestamp < this.windowMs);
    bucket.failures.push(now);
    if (bucket.failures.length >= maxFailures) {
      bucket.lockedUntil = now + this.lockMs;
      bucket.failures = [];
    }
    this.buckets.set(key, bucket);
  }

  private userKey(username: string): string {
    return `u:${username.toLowerCase()}`;
  }

  private ipKey(ip: string): string {
    return `i:${ip}`;
  }

  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets.entries()) {
      bucket.failures = bucket.failures.filter((timestamp) => now - timestamp < this.windowMs);
      if (bucket.failures.length === 0 && bucket.lockedUntil <= now) {
        this.buckets.delete(key);
      }
    }
    if (this.buckets.size > 20_000) {
      const excess = this.buckets.size - 20_000;
      let removed = 0;
      for (const key of this.buckets.keys()) {
        this.buckets.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }
}

export interface WsTicket {
  userId: string;
  authSessionId: string;
  expiresAt: number;
  workspaceId?: string;
  preparation?: boolean;
}

export class TicketStore {
  private readonly tickets = new Map<string, WsTicket>();
  private lastSweep = Date.now();

  constructor(
    private readonly ttlMs = 30_000,
    private readonly maxTickets = 5_000,
  ) {}

  create(
    userId: string,
    authSessionId: string,
    options: { workspaceId?: string; preparation?: boolean } = {},
  ): { ticket: string; expiresInMs: number } {
    this.sweep();
    if (this.tickets.size >= this.maxTickets) {
      const oldest = this.tickets.keys().next();
      if (!oldest.done) this.tickets.delete(oldest.value);
    }
    const ticket = generateOpaqueToken(32);
    this.tickets.set(ticket, {
      userId,
      authSessionId,
      expiresAt: Date.now() + this.ttlMs,
      ...options,
    });
    return { ticket, expiresInMs: this.ttlMs };
  }

  consume(ticket: string): WsTicket | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return entry;
  }

  deleteForSession(authSessionId: string): void {
    for (const [ticket, entry] of this.tickets.entries()) {
      if (entry.authSessionId === authSessionId) {
        this.tickets.delete(ticket);
      }
    }
  }

  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < 30_000) return;
    this.lastSweep = now;
    for (const [ticket, entry] of this.tickets.entries()) {
      if (entry.expiresAt <= now) this.tickets.delete(ticket);
    }
  }
}

/**
 * Small in-process limiter for unauthenticated token redemption and for
 * issuing links from the trusted bot channel. It counts every accepted
 * request in a sliding window and is intentionally independent of the
 * password-login failure buckets.
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = Date.now();

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
  ) {}

  consume(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    this.sweep(now);
    const timestamps = (this.buckets.get(key) ?? []).filter((timestamp) => now - timestamp < this.windowMs);
    if (timestamps.length >= this.maxRequests) {
      this.buckets.set(key, timestamps);
      const oldest = timestamps[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
      };
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, timestamps] of this.buckets.entries()) {
      const live = timestamps.filter((timestamp) => now - timestamp < this.windowMs);
      if (live.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, live);
      }
    }
    if (this.buckets.size > 20_000) {
      const excess = this.buckets.size - 20_000;
      let removed = 0;
      for (const key of this.buckets.keys()) {
        this.buckets.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }
}
