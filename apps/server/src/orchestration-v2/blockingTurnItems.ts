import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

/** Cancels a turn item whose tool call blocks its run: a pending secret, a running host command. */
export const cancelBlockingItem = (
  item: OrchestrationV2TurnItem,
  now: DateTime.Utc,
): OrchestrationV2TurnItem | undefined => {
  const ended = { status: "cancelled", completedAt: now, updatedAt: now } as const;
  if (item.type === "secret_request" && item.secretStatus === "pending") {
    return { ...item, ...ended, secretStatus: "cancelled" };
  }
  if (item.type === "host_command" && item.hostCommandStatus === "running") {
    return { ...item, ...ended, hostCommandStatus: "cancelled" };
  }
  return undefined;
};
