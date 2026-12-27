/**
 * The jobs workers of an instance: every queue the api's own process serves, and the schedules that
 * are Perch's rather than somebody's (the nightly backup, the audit retention, the daily clean-up).
 * The `api` and `worker` entrypoints and laptop mode all start these, so what the settings promise runs
 * wherever Perch does (ADR-0224). A worker runs its jobs one after the other, and an index pass can take
 * minutes, so passes have one to themselves: a bot's nine o'clock does not wait for somebody's repository
 * (ADR-0212). Nor does it wait for a server that does not answer, so outbound webhooks have one too
 * (ADR-0221), and so does asking a provider how a deploy is going (ADR-0223).
 */
import type { JobPayload, Queue } from "@perch/jobs";
import type { Deps } from "../context.ts";
import { AUDIT_QUEUE } from "../services/audit.ts";
import { BACKUPS_QUEUE } from "../services/backups.ts";
import { DEPLOYS_QUEUE } from "../services/deploys.ts";
import { OUTBOUND_QUEUE } from "../services/outbound-webhooks.ts";
import { REPO_INDEX_QUEUE } from "../services/repo-index.ts";
import {
  auditJobHandlers,
  backupJobHandlers,
  scheduleAuditRetention,
  scheduleBackups,
} from "./backups.ts";
import {
  HOUSEKEEPING_QUEUE,
  housekeepingJobHandlers,
  scheduleHousekeeping,
} from "./housekeeping.ts";
import { repoIndexJobHandlers } from "./repo-index.ts";

type JobHandlers = Parameters<Queue["worker"]>[0]["handlers"];
type StopWorkers = () => Promise<void>;

/** Puts Perch's own schedules in place and starts its workers; answers with what stops them. */
export async function startInstanceWorkers(deps: Deps): Promise<StopWorkers> {
  // Cron rows, put in place (or taken away) every time a worker starts.
  await scheduleBackups(deps);
  await scheduleAuditRetention(deps);
  await scheduleHousekeeping(deps);
  return startWorkers(deps.queue, {
    queues: ["system", "bots", BACKUPS_QUEUE, AUDIT_QUEUE, HOUSEKEEPING_QUEUE],
    handlers: {
      ...deps.bots.jobHandlers(),
      ...repoIndexJobHandlers(deps),
      ...backupJobHandlers(deps),
      ...auditJobHandlers(deps),
      ...housekeepingJobHandlers(deps),
      ...deps.outboundWebhooks.jobHandlers(),
      [DEPLOYS_QUEUE]: (job, { signal }) => deps.deploys.follow(job.payload as JobPayload, signal),
    },
  });
}

/** Starts them, on these queues, the index's, the webhooks' and the deploys', and answers with what stops them. */
export function startWorkers(
  queue: Queue,
  options: { queues: readonly string[]; handlers: JobHandlers },
): StopWorkers {
  const { handlers } = options;
  const workers = [
    queue.worker({ queues: [...options.queues], handlers }),
    queue.worker({ queues: [REPO_INDEX_QUEUE], handlers }),
    queue.worker({ queues: [OUTBOUND_QUEUE], handlers }),
    queue.worker({ queues: [DEPLOYS_QUEUE], handlers, concurrency: 4, pollIntervalMs: 2_000 }),
  ];
  for (const worker of workers) worker.start();
  return async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
  };
}
