/**
 * @perch/jobs: the Postgres queue (spec §2, §6 jobs). Claims use `FOR UPDATE SKIP LOCKED` and are
 * renewed for as long as the job runs, so a long one is not run twice; a worker that dies mid-job loses
 * its lock after `lockTimeoutMs` and another worker reclaims the row; failures retry with exponential
 * backoff up to max_attempts; cron rows (croner) reschedule themselves after each run, and after a run
 * whose retries all failed or whose worker died every time, so a bad night costs that night and not the
 * schedule (ADR-0175, ADR-0224).
 */
import { type Db, errorText, type Job, newId, schema } from "@perch/db";
import { Cron } from "croner";
import { and, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";

const { jobs } = schema;

export type JobPayload = Record<string, unknown>;

export type EnqueueOptions = {
  queue: string;
  payload?: JobPayload;
  runAt?: Date;
  maxAttempts?: number;
};

export type ScheduleOptions = {
  /** Stable identity: scheduling the same key again updates the row instead of adding one. */
  key: string;
  queue: string;
  /** croner expression; 5 fields or 6 with seconds. */
  cron: string;
  /**
   * The zone the expression is read in (task 3.5). "0 9 * * 1-5" means nine in the morning where
   * whoever wrote it lives, and that is a different instant in March than in July. UTC by default,
   * which is what every schedule made before this one meant.
   */
  timezone?: string;
  payload?: JobPayload;
  maxAttempts?: number;
};

export type JobHandler = (
  job: Job,
  ctx: { workerId: string; signal: AbortSignal },
) => Promise<void> | void;

export type WorkerOptions = {
  queues: string[];
  handlers: Record<string, JobHandler>;
  workerId?: string;
  pollIntervalMs?: number;
  /**
   * A lock older than this is considered abandoned (crashed worker) and can be reclaimed. A worker
   * renews its own three times in this long, so it says nothing about how long a job may take.
   */
  lockTimeoutMs?: number;
  /** How many jobs this worker has at once; one when unset. */
  concurrency?: number;
  /** Unset, the queue's own `onError` is told. */
  onError?: (error: unknown, job: Job) => void;
  /**
   * The queue itself failed (a claim, or recording a job's outcome), usually because the database
   * went away for a moment. The loop reports it here, sleeps one poll interval and carries on.
   */
  onLoopError?: (error: unknown) => void;
  now?: () => Date;
};

export type Worker = {
  readonly id: string;
  start(): void;
  stop(): Promise<void>;
  /** Claims and runs at most one job right now; returns it, or null when nothing is due. */
  tick(): Promise<Job | null>;
};

export type QueueOptions = {
  db: Db;
  now?: () => Date;
  /** Where the queue's workers report unless they are told otherwise: the process's log. */
  onError?: (error: unknown, job: Job) => void;
  onLoopError?: (error: unknown) => void;
};

export type Queue = {
  enqueue(options: EnqueueOptions): Promise<Job>;
  schedule(options: ScheduleOptions): Promise<Job>;
  unschedule(key: string): Promise<boolean>;
  get(id: string): Promise<Job | null>;
  /** Claims one due job for a worker, or null. Exposed for tests and for the worker loop. */
  claim(queues: string[], workerId: string, lockTimeoutMs: number): Promise<Job | null>;
  /** Says that the job is still being worked on by whoever claimed it. */
  renew(job: Job): Promise<void>;
  complete(job: Job): Promise<void>;
  fail(job: Job, error: unknown): Promise<void>;
  worker(options: WorkerOptions): Worker;
};

/** Exponential backoff with jitter: 2s, 4s, 8s … capped at one hour. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(2_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
  return Math.round(base * (0.8 + random() * 0.4));
}

/** Whether a zone name is one this runtime knows, so a typo is caught where it was written. */
export function knownTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function nextCronRun(expression: string, from: Date, timezone = "UTC"): Date {
  const zone = knownTimezone(timezone) ? timezone : "UTC";
  const next = new Cron(expression, { timezone: zone }).nextRun(from);
  if (!next) throw new Error(`cron expression "${expression}" has no future run`);
  return next;
}

/** The next run, or null for an expression that has none left (a row that fails then stays put). */
function nextOccurrence(expression: string, from: Date, timezone: string | null): Date | null {
  try {
    return nextCronRun(expression, from, timezone ?? "UTC");
  } catch {
    return null;
  }
}

/**
 * A sleep that ends early on abort — and leaves nothing behind either way. The listener is
 * removed when the timer fires: a worker polls every second for the life of the process, and one
 * closure per poll kept on the same signal was a leak that grew for as long as it ran.
 */
export function abortableSleep(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createQueue(options: QueueOptions): Queue {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const reportJob =
    options.onError ??
    ((error: unknown, job: Job) =>
      console.error(`[jobs] ${job.queue}/${job.id} failed: ${errorText(error)}`));
  const reportLoop =
    options.onLoopError ??
    ((error: unknown) => console.error(`[jobs] the worker loop failed: ${errorText(error)}`));

  /** The row while this claim holds it: a worker that lost its claim has no say over the next one's. */
  const held = (job: Job) => and(eq(jobs.id, job.id), eq(jobs.lockedBy, job.lockedBy ?? ""));

  /** Free to be claimed: unlocked, or locked by a worker that has not been heard of since. */
  const unheld = (staleBefore: Date) => or(isNull(jobs.lockedAt), lt(jobs.lockedAt, staleBefore));

  /**
   * Schedules whose worker was killed at every attempt. `fail()` never heard of them, so the row is
   * out of attempts and the claim passes it by, for ever: they start over at the next occurrence, as
   * one whose attempts all failed does, and somebody is told.
   */
  async function reviveSchedules(queues: string[], at: Date, staleBefore: Date): Promise<void> {
    const dead = and(
      inArray(jobs.queue, queues),
      isNotNull(jobs.cron),
      gte(jobs.attempts, jobs.maxAttempts),
      unheld(staleBefore),
    );
    for (const job of await db.select().from(jobs).where(dead)) {
      const next = nextOccurrence(job.cron ?? "", at, job.timezone);
      if (!next) continue;
      const error = new Error(
        `the worker stopped during this job ${job.attempts} times; it runs again at ${next.toISOString()}`,
      );
      const [revived] = await db
        .update(jobs)
        .set({
          lockedBy: null,
          lockedAt: null,
          attempts: 0,
          lastError: error.message,
          runAt: next,
          updatedAt: at,
        })
        .where(and(eq(jobs.id, job.id), dead))
        .returning();
      if (revived) reportJob(error, revived);
    }
  }

  const queue: Queue = {
    async enqueue(o) {
      const [row] = await db
        .insert(jobs)
        .values({
          id: newId(),
          queue: o.queue,
          payload: o.payload ?? {},
          runAt: o.runAt ?? now(),
          maxAttempts: o.maxAttempts ?? 5,
        })
        .returning();
      if (!row) throw new Error("enqueue returned no row");
      return row;
    },

    async schedule(o) {
      if (o.timezone && !knownTimezone(o.timezone)) {
        throw new Error(`"${o.timezone}" is not a time zone this machine knows`);
      }
      const timezone = o.timezone ?? "UTC";
      const runAt = nextCronRun(o.cron, now(), timezone);
      // Scheduling the same expression in the same zone again (every boot does) keeps a run that
      // is already due: an instance that was off at three still takes the night's backup when it
      // comes back. A changed expression or zone is a new schedule and moves the run (ADR-0175).
      const sameSchedule = sql`${jobs.cron} = excluded.cron and ${jobs.timezone} is not distinct from excluded.timezone`;
      const [row] = await db
        .insert(jobs)
        .values({
          id: newId(),
          key: o.key,
          queue: o.queue,
          cron: o.cron,
          timezone,
          payload: o.payload ?? {},
          runAt,
          maxAttempts: o.maxAttempts ?? 5,
        })
        .onConflictDoUpdate({
          target: jobs.key,
          targetWhere: sql`${jobs.key} is not null`,
          set: {
            queue: o.queue,
            cron: o.cron,
            timezone,
            payload: o.payload ?? {},
            runAt: sql`case when ${sameSchedule} then least(${jobs.runAt}, excluded.run_at) else excluded.run_at end`,
            attempts: 0,
            lastError: null,
          },
        })
        .returning();
      if (!row) throw new Error("schedule returned no row");
      return row;
    },

    async unschedule(key) {
      const deleted = await db.delete(jobs).where(eq(jobs.key, key)).returning({ id: jobs.id });
      return deleted.length > 0;
    },

    async get(id) {
      const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
      return row ?? null;
    },

    async claim(queues, workerId, lockTimeoutMs) {
      if (queues.length === 0) return null;
      const at = now();
      const staleBefore = new Date(at.getTime() - lockTimeoutMs);
      // The operators bind `at` and `staleBefore` through the column encoders (ISO strings). A bare Date
      // inside a sql`` template reaches postgres.js unserialized and crashes the worker (ADR-0061).
      const due = db
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            inArray(jobs.queue, queues),
            lte(jobs.runAt, at),
            lt(jobs.attempts, jobs.maxAttempts),
            unheld(staleBefore),
          ),
        )
        .orderBy(jobs.runAt)
        .limit(1)
        .for("update", { skipLocked: true });
      const [row] = await db
        .update(jobs)
        .set({
          lockedBy: workerId,
          lockedAt: at,
          attempts: sql`${jobs.attempts} + 1`,
          updatedAt: at,
        })
        .where(eq(jobs.id, due))
        .returning();
      if (row) return row;
      await reviveSchedules(queues, at, staleBefore);
      return null;
    },

    async renew(job) {
      await db.update(jobs).set({ lockedAt: now() }).where(held(job));
    },

    async complete(job) {
      if (job.cron) {
        const runAt = nextCronRun(job.cron, now(), job.timezone ?? "UTC");
        await db
          .update(jobs)
          .set({
            lockedBy: null,
            lockedAt: null,
            attempts: 0,
            lastError: null,
            runAt,
            updatedAt: now(),
          })
          .where(held(job));
        return;
      }
      await db.delete(jobs).where(held(job));
    },

    async fail(job, error) {
      // Kept on the row, in every backup, and shown beside a schedule: never what a query was given.
      const message = errorText(error);
      const exhausted = job.attempts >= job.maxAttempts;
      const at = now();
      // A cron row out of retries starts over at its next occurrence rather than dying: the claim
      // query skips an exhausted row for ever, and a schedule that stopped because one night
      // failed would stop the backups (or the digest) with nobody told. lastError stays.
      const next = exhausted && job.cron ? nextOccurrence(job.cron, at, job.timezone) : null;
      await db
        .update(jobs)
        .set({
          lockedBy: null,
          lockedAt: null,
          lastError: message.slice(0, 4000),
          // Exhausted one-off jobs keep their row for inspection; the claim query skips them.
          runAt: next ?? (exhausted ? job.runAt : new Date(at.getTime() + backoffMs(job.attempts))),
          ...(next ? { attempts: 0 } : {}),
          updatedAt: at,
        })
        .where(held(job));
    },

    worker(o) {
      const id = o.workerId ?? `worker-${newId().slice(-8)}`;
      const pollIntervalMs = o.pollIntervalMs ?? 1_000;
      const lockTimeoutMs = o.lockTimeoutMs ?? 60_000;
      const concurrency = o.concurrency ?? 1;
      const onError = o.onError ?? reportJob;
      const onLoopError = o.onLoopError ?? reportLoop;
      const abort = new AbortController();
      let running = false;
      let lanes: Promise<void>[] = [];

      const runJob = async (job: Job): Promise<void> => {
        const handler = o.handlers[job.queue];
        const beat = setInterval(() => void queue.renew(job).catch(onLoopError), lockTimeoutMs / 3);
        try {
          if (!handler) throw new Error(`no handler for queue ${job.queue}`);
          await handler(job, { workerId: id, signal: abort.signal });
          await queue.complete(job);
        } catch (error) {
          onError(error, job);
          try {
            await queue.fail(job, error);
          } catch (failed) {
            // The outcome could not be written (the database went away). The lock times out and
            // another claim retries the job; the worker itself carries on.
            onLoopError(failed);
          }
        } finally {
          clearInterval(beat);
        }
      };

      const tick = async (): Promise<Job | null> => {
        const job = await queue.claim(o.queues, id, lockTimeoutMs);
        if (job) await runJob(job);
        return job;
      };

      const sleep = (ms: number) => abortableSleep(abort.signal, ms);

      /** One job after another for as long as the worker runs; `concurrency` of these side by side. */
      const lane = async (): Promise<void> => {
        while (running) {
          let job: Job | null = null;
          try {
            job = await tick();
          } catch (error) {
            // Nobody awaits this loop until stop(), so an error leaving it would be an
            // unhandled rejection, and Bun ends the process on one. A database that restarts
            // under a running worker is ordinary: report it, wait a poll, and try again.
            onLoopError(error);
          }
          if (!job) await sleep(pollIntervalMs);
        }
      };

      return {
        id,
        start() {
          if (running) return;
          running = true;
          lanes = Array.from({ length: concurrency }, lane);
        },
        async stop() {
          running = false;
          abort.abort();
          await Promise.all(lanes);
          lanes = [];
        },
        tick,
      };
    },
  };
  return queue;
}
