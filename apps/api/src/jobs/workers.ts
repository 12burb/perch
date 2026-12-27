/**
 * The workers of one process: `api`, `worker` and laptop mode start the same three. A worker runs its
 * jobs one after the other, and an index pass can take minutes, so passes have one to themselves: a
 * bot's nine o'clock does not wait for somebody's repository (ADR-0212). Nor does it wait for a server
 * that does not answer, so outbound webhooks have one too.
 */
import type { Queue } from "@perch/jobs";
import { OUTBOUND_QUEUE } from "../services/outbound-webhooks.ts";
import { REPO_INDEX_QUEUE } from "../services/repo-index.ts";

type JobHandlers = Parameters<Queue["worker"]>[0]["handlers"];

/**
 * How long a pass may hold its job before another process takes it for abandoned. The queue's own
 * minute is shorter than a pass over a large repository, which would then be read, and paid for, twice.
 */
const INDEX_LOCK_MS = 30 * 60_000;

/** Starts them, on these queues, the index's and the webhooks', and answers with what stops them. */
export function startWorkers(
  queue: Queue,
  options: { queues: readonly string[]; handlers: JobHandlers },
): () => Promise<void> {
  const { handlers } = options;
  const workers = [
    queue.worker({ queues: [...options.queues], handlers }),
    queue.worker({ queues: [REPO_INDEX_QUEUE], handlers, lockTimeoutMs: INDEX_LOCK_MS }),
    queue.worker({ queues: [OUTBOUND_QUEUE], handlers }),
  ];
  for (const worker of workers) worker.start();
  return async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
  };
}
