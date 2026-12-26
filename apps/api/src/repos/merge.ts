/**
 * merge_queue_entries (spec §5.7; task 3.15). The queue is the order the rows were made in, so
 * the position is allocated the way a work item's number is: inside the insert, with the unique
 * index as the arbiter.
 */
import type { Db, MergeQueueEntry, MergeState, NewMergeQueueEntry } from "@perch/db";
import { schema } from "@perch/db";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { isUniqueViolation } from "../errors.ts";
import { storable } from "./storable.ts";

const { mergeQueueEntries } = schema;

export async function enqueue(
  db: Db,
  values: Omit<NewMergeQueueEntry, "position">,
): Promise<MergeQueueEntry> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const [row] = await db
        .insert(mergeQueueEntries)
        .values({
          ...values,
          position: sql`(select coalesce(max(${mergeQueueEntries.position}), 0) + 1 from ${mergeQueueEntries} where ${mergeQueueEntries.projectId} = ${sql.param(values.projectId, mergeQueueEntries.projectId)})`,
        })
        .returning();
      if (!row) throw new Error("merge queue insert returned no row");
      return row;
    } catch (error) {
      if (!isUniqueViolation(error, "merge_queue_position_idx")) throw error;
    }
  }
  throw new Error("could not take a place in the queue");
}

export async function getEntry(db: Db, id: string): Promise<MergeQueueEntry | null> {
  const [row] = await db
    .select()
    .from(mergeQueueEntries)
    .where(eq(mergeQueueEntries.id, id))
    .limit(1);
  return row ?? null;
}

/** A project's queue in the order it is worked: what waits, and the latest of what has finished. */
export async function listQueue(
  db: Db,
  projectId: string,
  states?: readonly MergeState[],
): Promise<MergeQueueEntry[]> {
  const where = [eq(mergeQueueEntries.projectId, projectId)];
  if (states?.length) where.push(inArray(mergeQueueEntries.state, [...states]));
  // Positions only grow, so the last ones are the ones still going on.
  const latest = await db
    .select()
    .from(mergeQueueEntries)
    .where(and(...where))
    .orderBy(desc(mergeQueueEntries.position))
    .limit(200);
  return latest.reverse();
}

/**
 * The next branch to land, claimed so that two api processes cannot both land it. The update is
 * the lock: only one of them changes a row from waiting to landing.
 */
export async function claimNext(db: Db, projectId: string): Promise<MergeQueueEntry | null> {
  const [next] = await db
    .select({ id: mergeQueueEntries.id })
    .from(mergeQueueEntries)
    .where(and(eq(mergeQueueEntries.projectId, projectId), eq(mergeQueueEntries.state, "waiting")))
    .orderBy(asc(mergeQueueEntries.position))
    .limit(1);
  if (!next) return null;
  const [claimed] = await db
    .update(mergeQueueEntries)
    .set({ state: "landing", startedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(mergeQueueEntries.id, next.id), eq(mergeQueueEntries.state, "waiting")))
    .returning();
  return claimed ?? null;
}

/**
 * Entries that have been "landing" since before `since`: a landing the api never finished (it
 * restarted mid-way, or a check never came back) would otherwise hold the project's queue for
 * ever, since only the process that claimed a row moves it on (ADR-0165).
 */
export async function staleLanding(
  db: Db,
  projectId: string,
  since: Date,
): Promise<MergeQueueEntry[]> {
  return db
    .select()
    .from(mergeQueueEntries)
    .where(
      and(
        eq(mergeQueueEntries.projectId, projectId),
        eq(mergeQueueEntries.state, "landing"),
        or(
          lt(mergeQueueEntries.startedAt, since),
          and(isNull(mergeQueueEntries.startedAt), lt(mergeQueueEntries.updatedAt, since)),
        ),
      ),
    );
}

/**
 * Every project with something still to do in its queue: a branch waiting, or one a landing claimed.
 * It is what a restart has to pick back up, since only a pump moves a queue and pumps live in memory.
 */
export async function queuedProjects(db: Db): Promise<string[]> {
  const rows = await db
    .selectDistinct({ projectId: mergeQueueEntries.projectId })
    .from(mergeQueueEntries)
    .where(inArray(mergeQueueEntries.state, ["waiting", "landing"]))
    .limit(1000);
  return rows.map((row) => row.projectId);
}

/** True while something is already landing on this project: a queue lands one at a time. */
export async function landing(db: Db, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: mergeQueueEntries.id })
    .from(mergeQueueEntries)
    .where(and(eq(mergeQueueEntries.projectId, projectId), eq(mergeQueueEntries.state, "landing")))
    .limit(1);
  return Boolean(row);
}

/**
 * Takes a branch out of the queue, if its turn has not come: the update is the claim, as `claimNext`
 * is, so an entry is either landing or taken out and never both.
 */
export async function cancelWaiting(db: Db, id: string): Promise<MergeQueueEntry | null> {
  const [row] = await db
    .update(mergeQueueEntries)
    .set({ state: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(mergeQueueEntries.id, id), eq(mergeQueueEntries.state, "waiting")))
    .returning();
  return row ?? null;
}

/** The branches of a project that are landing right now: one at most, unless a landing was lost. */
export async function landingBranches(db: Db, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ branch: mergeQueueEntries.branch })
    .from(mergeQueueEntries)
    .where(and(eq(mergeQueueEntries.projectId, projectId), eq(mergeQueueEntries.state, "landing")));
  return rows.map((row) => row.branch);
}

export async function updateEntry(
  db: Db,
  id: string,
  patch: Partial<Omit<NewMergeQueueEntry, "id" | "position" | "projectId" | "workspaceId">>,
): Promise<MergeQueueEntry | null> {
  const [row] = await db
    .update(mergeQueueEntries)
    .set({ ...storable(patch), updatedAt: new Date() })
    .where(eq(mergeQueueEntries.id, id))
    .returning();
  return row ?? null;
}

/** Whether this branch is already in the queue and has not finished. */
export async function waitingFor(
  db: Db,
  projectId: string,
  branch: string,
): Promise<MergeQueueEntry | null> {
  const [row] = await db
    .select()
    .from(mergeQueueEntries)
    .where(
      and(
        eq(mergeQueueEntries.projectId, projectId),
        eq(mergeQueueEntries.branch, branch),
        inArray(mergeQueueEntries.state, ["waiting", "landing"]),
      ),
    )
    .orderBy(desc(mergeQueueEntries.position))
    .limit(1);
  return row ?? null;
}
