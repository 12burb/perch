/**
 * Shells still to be ended (ADR-0199): somebody has left a workspace, and a runner that may have
 * theirs running has not said that it ended them. Each is a one-off row of the job queue, so a
 * restart of the api forgets none, and a backup carries none to another machine. No worker polls for
 * them: whether there is anybody to ask is the runner's to say, by registering (services/shells.ts).
 */
import { type Db, schema } from "@perch/db";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";

const { jobs } = schema;

const QUEUE = "runner.end_shells";

const leaverSchema = z.object({ workspaceId: z.uuid(), userId: z.uuid() });
/** Somebody, and the workspace they have left. */
export type Leaver = z.infer<typeof leaverSchema>;

const keyOf = (runnerId: string, who: Leaver) =>
  `${QUEUE}:${runnerId}:${who.workspaceId}:${who.userId}`;

/** Writes down that these runners have somebody's shells to end; saying so again changes nothing. */
export async function oweShells(
  db: Db,
  runnerIds: readonly string[],
  { workspaceId, userId }: Leaver,
): Promise<void> {
  if (runnerIds.length === 0) return;
  const who = { workspaceId, userId };
  await db
    .insert(jobs)
    .values(runnerIds.map((id) => ({ queue: QUEUE, key: keyOf(id, who), payload: who })))
    .onConflictDoNothing({ target: jobs.key, where: sql`${jobs.key} is not null` });
}

/** Whose shells a runner still has to end, longest owed first. */
export async function shellsOwed(db: Db, runnerId: string): Promise<Leaver[]> {
  const rows = await db
    .select({ payload: jobs.payload })
    .from(jobs)
    .where(and(eq(jobs.queue, QUEUE), like(jobs.key, `${QUEUE}:${runnerId}:%`)))
    .orderBy(jobs.createdAt, jobs.id);
  return rows.map((row) => leaverSchema.parse(row.payload));
}

/** They have been ended, or are somebody's who is a member again. */
export async function settleShells(db: Db, runnerId: string, who: Leaver): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), eq(jobs.key, keyOf(runnerId, who))));
}

/** The runner has been removed: nobody is left to ask. */
export async function forgetShells(db: Db, runnerId: string): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.queue, QUEUE), like(jobs.key, `${QUEUE}:${runnerId}:%`)));
}
