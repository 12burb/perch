/**
 * Project directories still to be removed (ADR-0205): the project has been deleted, and the runner its
 * files are on was away, or could not remove them. Kept as shells still to be ended are
 * (repos/shells.ts): one-off rows of the job queue that no worker polls, so a restart forgets none and
 * a backup carries none to another machine.
 */
import { type Db, schema } from "@perch/db";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";

const { jobs } = schema;

const QUEUE = "runner.remove_project";

const doomedSchema = z.object({ workspaceId: z.uuid(), projectId: z.uuid(), userId: z.uuid() });
/** A deleted project, and who deleted it: a runner is asked on somebody's behalf. */
export type Doomed = z.infer<typeof doomedSchema>;

/**
 * Where the files are: on somebody's own machine, named by its runner's id, or on the volume of the
 * hosted runners, whose rows come and go while it stays.
 */
export type Place = { machine: string } | "hosted";

const prefixOf = (place: Place, workspaceId: string | null) =>
  place === "hosted"
    ? `${QUEUE}:hosted:${workspaceId === null ? "" : `${workspaceId}:`}`
    : `${QUEUE}:${place.machine}:`;

const keyOf = (place: Place, doomed: Doomed) =>
  `${prefixOf(place, doomed.workspaceId)}${doomed.projectId}`;

/** Writes down that a project's directory is still to be removed; saying so again changes nothing. */
export async function oweRemoval(
  db: Pick<Db, "insert">,
  place: Place,
  doomed: Doomed,
): Promise<void> {
  await db
    .insert(jobs)
    .values({ queue: QUEUE, key: keyOf(place, doomed), payload: { ...doomed } })
    .onConflictDoNothing({ target: jobs.key, where: sql`${jobs.key} is not null` });
}

/**
 * What is still to be removed somewhere, longest owed first. `workspaceId`: of hosted runners, whose
 * files the one asking has; null for the shared one, which has everybody's.
 */
export async function removalsOwed(
  db: Db,
  place: Place,
  workspaceId: string | null,
): Promise<Doomed[]> {
  const rows = await db
    .select({ payload: jobs.payload })
    .from(jobs)
    .where(and(eq(jobs.queue, QUEUE), like(jobs.key, `${prefixOf(place, workspaceId)}%`)))
    .orderBy(jobs.createdAt, jobs.id);
  return rows.map((row) => doomedSchema.parse(row.payload));
}

/** It has been removed. */
export async function settleRemoval(db: Db, place: Place, doomed: Doomed): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), eq(jobs.key, keyOf(place, doomed))));
}

/** Somebody's machine has been removed: nobody is left to ask. */
export async function forgetRemovals(db: Db, machine: string): Promise<void> {
  const owed = like(jobs.key, `${prefixOf({ machine }, null)}%`);
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), owed));
}
