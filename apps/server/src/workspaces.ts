import { createHmac } from "node:crypto";
import type { AppConfig, SlotConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { constantTimeEqual } from "./security.js";
import type { Store, WorkspaceRecord } from "./store.js";

export interface EnsuredWorkspace {
  workspace: WorkspaceRecord;
  slot: SlotConfig;
  wipeProfile: boolean;
}

export class WorkspaceService {
  private readonly slotsById: Map<string, SlotConfig>;

  constructor(
    private readonly store: Store,
    private readonly config: AppConfig,
  ) {
    this.slotsById = new Map(config.slots.map((slot) => [slot.id, slot]));
  }

  getSlot(slotId: string): SlotConfig | undefined {
    return this.slotsById.get(slotId);
  }

  tokenFor(workspaceId: string): string {
    return createHmac("sha256", this.config.internalApiSecret)
      .update(`workspace:${workspaceId}`)
      .digest("base64url");
  }

  verifyToken(workspaceId: string, token: string): boolean {
    return constantTimeEqual(this.tokenFor(workspaceId), token);
  }

  ensureForUser(userId: string, preferNotSlotId?: string): EnsuredWorkspace {
    const existing = this.store.getWorkspaceByUserId(userId);
    if (existing) {
      const slot = this.slotsById.get(existing.slot_id);
      if (slot) {
        this.store.touchWorkspace(existing.id);
        return { workspace: existing, slot, wipeProfile: false };
      }
      // A slot was removed from configuration. The old browser is no longer
      // addressable; drop the assignment so the account can get a new one.
      this.store.deleteWorkspaceById(existing.id);
    }

    const assignedSlots = new Set(this.store.listWorkspaces().map((workspace) => workspace.slot_id));
    const freeCandidates = this.config.slots.filter((slot) => !assignedSlots.has(slot.id));
    const free =
      freeCandidates.find((slot) => slot.id !== preferNotSlotId) ?? freeCandidates[0];
    if (!free) {
      throw new HttpError(
        503,
        "no_capacity",
        "Нет свободных рабочих пространств. Попробуйте позже или обратитесь к администратору.",
      );
    }
    const workspace = this.store.createWorkspace(userId, free.id);
    return { workspace, slot: free, wipeProfile: true };
  }

  releaseLocal(workspaceId: string): void {
    this.store.deleteWorkspaceById(workspaceId);
  }

  getActiveSlotCount(): number {
    return this.store.listWorkspaces().filter((workspace) => this.slotsById.has(workspace.slot_id)).length;
  }
}
