import { createHmac } from "node:crypto";

/**
 * Agent containers receive one secret pair per slot. Both values are derived
 * from the deployment-wide masters, but a compromised slot only ever holds its
 * own pair and cannot authenticate to another slot or read another profile's
 * files.
 */
export function deriveAgentSharedSecret(masterSecret: string, slotId: string): string {
  return createHmac("sha256", masterSecret).update(`agent-shared:${slotId}`).digest("hex");
}

export function deriveAgentInternalSecret(masterSecret: string, slotId: string): string {
  return createHmac("sha256", masterSecret).update(`agent-internal:${slotId}`).digest("hex");
}
