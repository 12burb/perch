/**
 * The jobs workers of an instance: every queue the api's own process serves, and the schedules that
 * are Perch's rather than somebody's (the nightly backup, the audit retention). The `api` and `worker`
 * entrypoints and laptop mode all start these, so what the settings promise runs wherever Perch does
 * (ADR-0224). A worker runs its jobs one after the other, and an index pass can take minutes, so passes
 * have one to themselves: a bot's nine o'clock does not wait for somebody's repository (ADR-0212), nor
 * for a provider that is slow to say how a deploy is going (ADR-0223).
 */
import type { JobPayload, Queue } from "@perch/jobs";
import type { Deps } from "../context.ts";
import { AUDIT_QUEUE } from "../services/audit.ts";
import { BACKUPS_QUEUE } from "../services/backups.ts";
import { DEPLOYS_QUEUE } from "../services/deploys.ts";
import { REPO_INDEX_QUEUE } from "../services/repo-index.ts";
import {
  auditJobHandlers,
  backupJobHandlers,
  scheduleAuditRetention,
  scheduleBackups,
} from "./backups.ts";
import { repoIndexJobHandlers } from "./repo-index.ts";

type JobHandlers = Parameters<Queue["worker"]>[0]["handlers"];
type StopWorkers = () => Promise<void>;

/** Puts Perch's own schedules in place and starts its workers; answers with what stops them. */
export async function startInstanceWorkers(deps: Deps): Promise<StopWorkers> {
  // Cron rows, put in place (or taken away) every time a worker starts.
  await scheduleBackups(deps);
  await scheduleAuditRetention(deps);
  return startWorkers(deps.queue, {
    queues: ["system", "bots", BACKUPS_QUEUE, AUDIT_QUEUE],
    handlers: {
      ...deps.bots.jobHandlers(),
      ...repoIndexJobHandlers(deps),
      ...backupJobHandlers(deps),
      ...auditJobHandlers(deps),
      [DEPLOYS_QUEUE]: (job) => deps.deploys.follow(job.payload as JobPayload),
    },
  });
}

/** Starts them: one on these queues, one on the index's, and one that asks providers about deploys. */
export function startWorkers(
  queue: Queue,
  options: { queues: readonly string[]; handlers: JobHandlers },
): StopWorkers {
  const { handlers } = options;
  const workers = [
    queue.worker({ queues: [...options.queues], handlers }),
    queue.worker({ queues: [REPO_INDEX_QUEUE], handlers }),
    queue.worker({ queues: [DEPLOYS_QUEUE], handlers, concurrency: 4, pollIntervalMs: 2_000 }),
  ];
  for (const worker of workers) worker.start();
  return async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
  };
}
