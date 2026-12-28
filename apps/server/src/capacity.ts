import { HttpError } from "./errors.js";

interface Seat {
  authSessionId: string;
  workspaceId: string;
  expiresAt: number;
}

/**
 * Same process and lifetime as the WebSocket bridge and one-use ticket stores.
 * Admission and insertion are synchronous, without an await between them.
 * A user can control only one browser at a time, including admin preparation.
 * A persistent Chrome profile alone never costs a seat.
 */
export class WorkspaceCapacity {
  private readonly seats = new Map<string, Seat>();

  constructor(
    private readonly limit: number,
    private readonly graceMs: number,
  ) {}

  private sweep(): void {
    const now = Date.now();
    for (const [userId, seat] of this.seats) {
      if (seat.expiresAt <= now) this.seats.delete(userId);
    }
  }

  snapshot() {
    this.sweep();
    let active = 0;
    for (const seat of this.seats.values()) {
      if (seat.expiresAt === Infinity) active++;
    }
    return {
      limit: this.limit,
      active,
      reserved: this.seats.size - active,
      available: Math.max(0, this.limit - this.seats.size),
    };
  }

  canEnter(userId: string): boolean {
    this.sweep();
    return this.seats.has(userId) || this.seats.size < this.limit;
  }

  assertAvailable(userId: string): void {
    if (!this.canEnter(userId)) {
      throw new HttpError(503, "no_capacity", "Все рабочие места временно заняты. Попробуйте чуть позже.");
    }
  }

  // An unused link takes no seat. Once redeemed, hold one while the client
  // fetches its WS ticket. A second window cannot demote an active bridge.
  reserve(userId: string, authSessionId: string, workspaceId: string, ttlMs: number): void {
    this.assertAvailable(userId);
    const current = this.seats.get(userId);
    if (current?.expiresAt === Infinity) return;
    const expiresAt = Math.max(current?.expiresAt ?? 0, Date.now() + ttlMs);
    this.seats.set(userId, { authSessionId, workspaceId, expiresAt });
  }

  connect(userId: string, authSessionId: string, workspaceId: string): void {
    this.assertAvailable(userId);
    this.seats.set(userId, { authSessionId, workspaceId, expiresAt: Infinity });
  }

  disconnect(userId: string): void {
    const seat = this.seats.get(userId);
    if (seat) seat.expiresAt = Date.now() + this.graceMs;
  }

  releaseUser(userId: string, exceptSessionId?: string): void {
    if (this.seats.get(userId)?.authSessionId !== exceptSessionId) this.seats.delete(userId);
  }

  releaseSession(authSessionId: string): void {
    for (const [userId, seat] of this.seats) {
      if (seat.authSessionId === authSessionId) this.seats.delete(userId);
    }
  }

  releaseWorkspace(workspaceId: string): void {
    for (const [userId, seat] of this.seats) {
      if (seat.workspaceId === workspaceId) this.seats.delete(userId);
    }
  }
}
