/**
 * The jobs worker of an instance: every queue the api's own process serves, and the schedules that are
 * Perch's rather than somebody's (the nightly backup, the audit retention). The `api` and `worker`
 * entrypoints and laptop mode all start this one, so what the settings promise runs wherever Perch
 * does (ADR-0224).
 */
import type { Worker } from "@perch/jobs";
import type { Deps } from "../context.ts";
import { AUDIT_QUEUE } from "../services/audit.ts";
import { BACKUPS_QUEUE } from "../services/backups.ts";
import { REPO_INDEX_QUEUE } from "../services/repo-index.ts";
import {
  auditJobHandlers,
  backupJobHandlers,
  scheduleAuditRetention,
  scheduleBackups,
} from "./backups.ts";
import { repoIndexJobHandlers } from "./repo-index.ts";

export async function startWorker(deps: Deps): Promise<Worker> {
  // Cron rows, put in place (or taken away) every time a worker starts.
  await scheduleBackups(deps);
  await scheduleAuditRetention(deps);
  const worker = deps.queue.worker({
    queues: ["system", "bots", REPO_INDEX_QUEUE, BACKUPS_QUEUE, AUDIT_QUEUE],
    handlers: {
      ...deps.bots.jobHandlers(),
      ...repoIndexJobHandlers(deps),
      ...backupJobHandlers(deps),
      ...auditJobHandlers(deps),
    },
  });
  worker.start();
  return worker;
}
