/**
 * What an inbox says about itself (spec §7.7; ADR-0215). An item leaves the queue in more ways than
 * its own button: a permission is answered in the session, a round ends, a thread is read. Whichever
 * it was, every device that shows the queue hears of it.
 */
import type { Bus } from "@perch/bus";
import type { Db, InboxItem } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import type { Logger } from "../logging.ts";
import { nextWaking, wakeItems } from "../repos/inbox.ts";

const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };
const LOOK_AGAIN_MS = 60 * 60 * 1000;

/** Dealt with: each of these has just gone out of somebody's queue for good. */
export async function tellResolved(
  bus: Bus,
  items: readonly InboxItem[],
  by: ActorContext = SYSTEM,
): Promise<void> {
  for (const item of items) await tell(bus, "inbox.resolved", item, by);
}

/**
 * Keeps an eye on what is put off, and brings each item back when its time comes. Nobody has to ask
 * for the queue to be told: it is back on every device, and on its badge. There is one moment to wait
 * for at a time, and it is worked out again when something is put off; the hour is for a clock that
 * was changed, or another process that put something off.
 */
export function startWaking(deps: { db: Db; bus: Bus; log: Logger }): () => void {
  const { db, bus, log } = deps;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const wait = (ms: number) => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => void wake(), Math.min(Math.max(ms, 0), LOOK_AGAIN_MS));
    // Not a reason for the process to stay.
    timer.unref?.();
  };
  const wake = async () => {
    try {
      for (const item of await wakeItems(db)) await tell(bus, "inbox.returned", item, SYSTEM);
      const next = await nextWaking(db);
      wait(next ? next.getTime() - Date.now() : LOOK_AGAIN_MS);
    } catch (error) {
      if (stopped) return;
      log.warn({ err: error }, "inbox: what was put off could not be looked at");
      wait(60_000);
    }
  };
  const off = bus.subscribe("inbox.snoozed", () => wake());
  void wake();
  return () => {
    stopped = true;
    off();
    clearTimeout(timer);
  };
}

/** Put off until later: out of the queue for now. */
export function tellSnoozed(bus: Bus, item: InboxItem, by: ActorContext): Promise<void> {
  return tell(bus, "inbox.snoozed", item, by);
}

async function tell(
  bus: Bus,
  event: "inbox.resolved" | "inbox.snoozed" | "inbox.returned",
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
