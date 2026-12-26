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

const keyOf = (runnerId: string, projectId: string) => `${QUEUE}:${runnerId}:${projectId}`;

/** Writes down that a runner has a project's directory to remove; saying so again changes nothing. */
export async function oweRemoval(
  db: Pick<Db, "insert">,
  runnerId: string,
  doomed: Doomed,
): Promise<void> {
  await db
    .insert(jobs)
    .values({ queue: QUEUE, key: keyOf(runnerId, doomed.projectId), payload: { ...doomed } })
    .onConflictDoNothing({ target: jobs.key, where: sql`${jobs.key} is not null` });
}

/** What a runner still has to remove, longest owed first. */
export async function removalsOwed(db: Db, runnerId: string): Promise<Doomed[]> {
  const rows = await db
    .select({ payload: jobs.payload })
    .from(jobs)
    .where(and(eq(jobs.queue, QUEUE), like(jobs.key, `${QUEUE}:${runnerId}:%`)))
    .orderBy(jobs.createdAt, jobs.id);
  return rows.map((row) => doomedSchema.parse(row.payload));
}

/** It has been removed. */
export async function settleRemoval(db: Db, runnerId: string, projectId: string): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), eq(jobs.key, keyOf(runnerId, projectId))));
}

/** The runner has been removed: nobody is left to ask. */
export async function forgetRemovals(db: Db, runnerId: string): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), like(jobs.key, `${QUEUE}:${runnerId}:%`)));
}
