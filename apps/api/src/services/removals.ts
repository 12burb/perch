/**
 * Removing the directory of a project that has been deleted, on the runner it is on (ADR-0205): at once
 * when that runner is there, and otherwise when it next registers, from what the deletion wrote down
 * (repos/removals.ts).
 */
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Db } from "@perch/db";
import { JSON_RPC_ERRORS, type RunnerLink } from "@perch/events";
import type { Logger } from "pino";
import { type Doomed, type Place, removalsOwed, settleRemoval } from "../repos/removals.ts";
import type { RunnerRegistry } from "../runners/registry.ts";

/** Whether that is settled: false when the runner has to be asked again. */
export async function removeDirectory(
  deps: { log: Logger },
  link: RunnerLink,
  doomed: Doomed,
): Promise<boolean> {
  const { workspaceId, projectId, userId } = doomed;
  try {
    await link.call("project.remove", {
      workspace_id: workspaceId,
      user_id: userId,
      project: projectId,
    });
    return true;
  } catch (error) {
    // Somebody's own machine does nothing for anybody else, an admin included: what is on it is theirs
    // to keep or remove.
    if ((error as { code?: unknown } | null)?.code === JSON_RPC_ERRORS.forbidden) return true;
    deps.log.warn({ err: error, projectId }, "project.remove on the runner failed");
    return false;
  }
}

/** Asks every runner that registers for what it still has to remove. */
export function startRemovals(deps: {
  db: Db;
  bus: Bus;
  registry: RunnerRegistry;
  log: Logger;
}): Unsubscribe {
  const { db, registry, log } = deps;
  let stopped = false;
  async function catchUp(
    runnerId: string,
    place: Place,
    workspaceId: string | null,
  ): Promise<void> {
    const link = registry.get(runnerId)?.link;
    if (!link) return;
    for (const doomed of await removalsOwed(db, place, workspaceId)) {
      // Gone again, or replaced: whoever registers next is asked for the rest.
      if (stopped || registry.get(runnerId)?.link !== link) return;
      if (await removeDirectory(deps, link, doomed)) {
        await settleRemoval(db, place, doomed);
      }
    }
  }
  const off = deps.bus.subscribe("runner.registered", (event) => {
    const { runnerId, kind, workspaceId } = event.payload;
    const place = kind === "hosted" ? "hosted" : { machine: runnerId };
    // Not waited for: a runner is there to be used before the last of these is gone.
    void catchUp(runnerId, place, workspaceId).catch((error: unknown) => {
      if (!stopped) log.warn({ err: error, runnerId }, "deleted projects were not removed");
    });
  });
  return () => {
    stopped = true;
    off();
  };
}
