/**
 * What is taken away once a day, half an hour before the backup, so that what somebody deleted is not
 * in the night's copy: the bytes of files no message has any more, and the memory of webhook
 * deliveries no provider would send again. Laptop mode runs it too: an instance of any size keeps
 * both (ADR-0221).
 */
import type { Queue } from "@perch/jobs";
import type { Deps } from "../context.ts";
import { forgetOldDeliveries } from "../repos/webhooks.ts";
import { sweepFiles } from "../services/files.ts";

type JobHandlers = Parameters<Queue["worker"]>[0]["handlers"];

export const HOUSEKEEPING_QUEUE = "housekeeping";
const HOUSEKEEPING_KEY = "housekeeping:daily";
const HOUSEKEEPING_CRON = "30 2 * * *";

const DAY_MS = 24 * 60 * 60_000;
/** A delivery is recognised as one Perch has had for this long; providers stop retrying in days. */
export const DELIVERIES_KEPT_MS = 30 * DAY_MS;

export async function keepHouse(
  deps: Pick<Deps, "db" | "env" | "log">,
  now = new Date(),
): Promise<void> {
  const deliveries = await forgetOldDeliveries(
    deps.db.db,
    new Date(now.getTime() - DELIVERIES_KEPT_MS),
  );
  const files = await sweepFiles(deps, now);
  if (deliveries + files > 0) deps.log.info({ deliveries, files }, "the daily clean-up is done");
}

export function housekeepingJobHandlers(deps: Deps): JobHandlers {
  return { [HOUSEKEEPING_QUEUE]: () => keepHouse(deps) };
}

export async function scheduleHousekeeping(deps: Pick<Deps, "queue">): Promise<void> {
  await deps.queue.schedule({
    key: HOUSEKEEPING_KEY,
    queue: HOUSEKEEPING_QUEUE,
    cron: HOUSEKEEPING_CRON,
  });
}
