import { createHmac } from "node:crypto";
import type { AppConfig, SlotConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { constantTimeEqual } from "./security.js";
import type { Store, WorkspaceRecord } from "./store.js";
import { deriveAgentInternalSecret } from "./agentSecrets.js";
import { KeyedAsyncLock } from "./asyncLock.js";

export interface EnsuredWorkspace {
  workspace: WorkspaceRecord;
  slot: SlotConfig;
  wipeProfile: boolean;
}

export class WorkspaceService {
  private readonly slotsById: Map<string, SlotConfig>;
  private readonly locks = new KeyedAsyncLock();

  constructor(
    private readonly store: Store,
    private readonly config: AppConfig,
  ) {
    this.slotsById = new Map(config.slots.map((slot) => [slot.id, slot]));
  }

  getSlot(slotId: string): SlotConfig | undefined {
    return this.slotsById.get(slotId);
  }

  runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.locks.run(key, task);
  }

  tokenFor(workspaceId: string): string {
    const workspace = this.store.getWorkspaceById(workspaceId);
    if (!workspace) return "";
    return createHmac("sha256", deriveAgentInternalSecret(this.config.internalApiSecret, workspace.slot_id))
      .update(`workspace:${workspaceId}`)
      .digest("base64url");
  }

  verifyToken(workspaceId: string, token: string): boolean {
    return constantTimeEqual(this.tokenFor(workspaceId), token);
  }

  hasSlotForUser(userId: string): boolean {
    const assigned = this.store.getWorkspaceByUserId(userId);
    return Boolean(assigned && this.slotsById.has(assigned.slot_id)) ||
      this.getActiveSlotCount() < this.slotsById.size;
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

  prepareForUser(
    adminUserId: string,
    targetUserId: string,
  ): { workspace: WorkspaceRecord; slot: SlotConfig; created: boolean } {
    const target = this.store.findUserById(targetUserId);
    if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
    if (target.role !== "employee") {
      throw new HttpError(409, "not_employee", "Подготовить место можно только сотруднику");
    }
    if (target.disabled === 1) {
      throw new HttpError(409, "user_disabled", "Сначала включите пользователя");
    }
    if (this.store.getWorkspaceByUserId(target.id)) {
      throw new HttpError(409, "workspace_already_assigned", "Рабочее место уже назначено");
    }
    const existing = this.store.getPreparationForTarget(target.id);
    if (existing) {
      if (existing.user_id !== adminUserId) {
        throw new HttpError(
          409,
          "preparation_in_progress",
          "Подготовку этого сотрудника уже выполняет другой администратор",
        );
      }
      const slot = this.slotsById.get(existing.slot_id);
      if (!slot) {
        throw new HttpError(409, "slot_missing", "Слот подготовки отсутствует в конфигурации");
      }
      return { workspace: existing, slot, created: false };
    }
    const workspace = this.store.createPreparationWorkspace(
      adminUserId,
      target.id,
      this.config.slots.map((slot) => slot.id),
    );
    if (!workspace) {
      throw new HttpError(
        503,
        "no_capacity",
        "Нет свободных рабочих пространств. Попробуйте позже или обратитесь к администратору.",
      );
    }
    if (workspace.user_id !== adminUserId || workspace.kind !== "preparation") {
      throw new HttpError(
        409,
        "preparation_in_progress",
        "Подготовку этого сотрудника уже выполняет другой администратор",
      );
    }
    const slot = this.slotsById.get(workspace.slot_id);
    if (!slot) {
      this.store.deleteWorkspaceById(workspace.id);
      throw new HttpError(409, "slot_missing", "Слот подготовки отсутствует в конфигурации");
    }
    return { workspace, slot, created: true };
  }

  completePreparation(
    slotId: string,
    actorUserId: string,
  ): { workspace: WorkspaceRecord; slot: SlotConfig; targetUserId: string } {
    const workspace = this.store.getWorkspaceBySlot(slotId);
    if (!workspace || workspace.kind !== "preparation" || !workspace.prepared_for_user_id) {
      throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
    }
    const target = this.store.findUserById(workspace.prepared_for_user_id);
    if (!target) {
      throw new HttpError(409, "user_not_found", "Сотрудник для подготовки не найден");
    }
    if (target.role !== "employee" || target.disabled === 1) {
      throw new HttpError(409, "user_unavailable", "Сотрудник недоступен для назначения");
    }
    if (this.store.getWorkspaceByUserId(target.id)) {
      throw new HttpError(409, "workspace_already_assigned", "Рабочее место уже назначено");
    }
    let converted: WorkspaceRecord | undefined;
    try {
      converted = this.store.convertPreparationToEmployee(workspace.id, target.id, actorUserId);
    } catch {
      throw new HttpError(409, "workspace_already_assigned", "Рабочее место уже назначено");
    }
    if (!converted) {
      throw new HttpError(409, "preparation_not_found", "Подготовка уже завершена");
    }
    const slot = this.slotsById.get(converted.slot_id);
    if (!slot) {
      throw new HttpError(409, "slot_missing", "Слот отсутствует в конфигурации");
    }
    return { workspace: converted, slot, targetUserId: target.id };
  }

  getActiveSlotCount(): number {
    return this.store.listWorkspaces().filter((workspace) => this.slotsById.has(workspace.slot_id)).length;
  }
}
