# @perch/jobs

The Postgres job queue on the `jobs` table (spec §2, §6): `FOR UPDATE SKIP LOCKED` claims, retries with
exponential backoff, cron via croner, a worker loop, and lock timeouts so a crashed worker's job is
reclaimed.

```ts
const queue = createQueue({ db });
await queue.enqueue({ queue: "email", payload: { to } });
await queue.schedule({ key: "telemetry.ping", queue: "system", cron: "0 3 * * *" });
const worker = queue.worker({ queues: ["email", "system"], handlers: { email: sendEmail, system: runSystem } });
worker.start();
```

Semantics: a claim bumps `attempts` and sets the lock; `complete` deletes the row (cron rows reschedule
to the next run instead); `fail` clears the lock, stores `last_error`, and moves `run_at` by the backoff
until `max_attempts`, after which a one-off row stays for inspection and is never claimed, while a cron
row starts over at its next occurrence with `last_error` kept. So does a cron row whose worker was
killed at every attempt, which calls neither: the next claim that finds nothing else to do puts it
back and tells `onError`. Scheduling a key again with the same
expression and zone keeps a `run_at` that is already due, so a run missed while the instance was off
happens when it comes back; a changed expression or zone moves it. A lock older than `lockTimeoutMs`
(default 60 s) counts as abandoned. The worker renews its own three times in that long while the
handler runs, so a job may take as long as it needs and is not run by a second worker meanwhile; one
that lost its lock all the same (its process was suspended) no longer writes the job's outcome.
`concurrency` (default 1) is how many jobs a worker has at once. An error from the queue itself (a claim, or recording an outcome)
goes to `onLoopError`, and the loop sleeps one poll interval and carries on. `onError`
and `onLoopError` are given to `createQueue` for all its workers, or to one worker; what is kept and
printed of a failed query never has the values it was given.
