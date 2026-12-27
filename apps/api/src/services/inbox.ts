/**
 * What an inbox says about itself (spec §7.7; ADR-0215). An item leaves the queue in more ways than
 * its own button: a permission is answered in the session, a round ends, a thread is read. Whichever
 * it was, every device that shows the queue hears of it.
 */
import type { Bus } from "@perch/bus";
import type { InboxItem } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";

/** Dealt with: each of these has just gone out of somebody's queue for good. */
export async function tellResolved(
  bus: Bus,
  items: readonly InboxItem[],
  by: ActorContext = { actor: { type: "system" }, meta: {} },
): Promise<void> {
  for (const item of items) await tell(bus, "inbox.resolved", item, by);
}

/** Put off until later: out of the queue for now. */
export function tellSnoozed(bus: Bus, item: InboxItem, by: ActorContext): Promise<void> {
  return tell(bus, "inbox.snoozed", item, by);
}

async function tell(
  bus: Bus,
  event: "inbox.resolved" | "inbox.snoozed",
  item: InboxItem,
  by: ActorContext,
): Promise<void> {
  await bus.publish(
    event,
    { workspaceId: item.workspaceId, userId: item.userId, inboxItemId: item.id },
    // Personal: it goes to its owner's topic and nowhere a workspace can watch.
    { ...by, topics: [`inbox:${item.userId}`] },
  );
}
