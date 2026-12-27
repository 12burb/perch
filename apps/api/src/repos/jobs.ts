/**
 * The jobs a bot's schedules are (spec §5.3 `schedule (cron)`; task 3.5), and the index passes a
 * project is waiting for. The queue owns these rows; this only reads them, so a list of schedules
 * can say when each one next fires.
 */
import { type Db, schema } from "@perch/db";
import { and, eq, isNull, like, lt, sql } from "drizzle-orm";

const { jobs } = schema;

export type ScheduledJob = {
  key: string;
  cron: string;
  timezone: string | null;
  runAt: Date;
  attempts: number;
  lastError: string | null;
};

/** Every cron row belonging to one bot, by the `bot:<id>:<index>` key `reschedule` writes. */
export async function scheduledJobsFor(db: Db, botId: string): Promise<ScheduledJob[]> {
  const rows = await db
    .select({
      key: jobs.key,
      cron: jobs.cron,
      timezone: jobs.timezone,
      runAt: jobs.runAt,
      attempts: jobs.attempts,
      lastError: jobs.lastError,
    })
    .from(jobs)
    .where(like(jobs.key, `bot:${botId}:%`));
  const out: ScheduledJob[] = [];
  for (const row of rows) {
    if (!row.key || !row.cron) continue;
    out.push({
      key: row.key,
      cron: row.cron,
      timezone: row.timezone,
      runAt: row.runAt,
      attempts: row.attempts,
      lastError: row.lastError,
    });
  }
  return out;
}

/**
 * Whether this person's job of this queue about this project is waiting to run. One that is running
 * does not count: it may have read a file before whoever asks now changed it. Neither does somebody
 * else's: it runs as them, on what they may reach.
 */
export async function isWaiting(
  db: Db,
  queue: string,
  about: { projectId: string; userId: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.queue, queue),
        isNull(jobs.lockedAt),
        lt(jobs.attempts, jobs.maxAttempts),
        sql`${jobs.payload}->>'projectId' = ${about.projectId}`,
        sql`${jobs.payload}->>'userId' = ${about.userId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}
