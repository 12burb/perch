/**
 * What runs in a project that is being removed ends first (ADR-0216): its dev server, everybody's
 * shells in it, its agents and its MCP servers, and on Linux whatever else is in its directory, which
 * a shell may have left there. Otherwise it goes on in a directory that is gone, holding its port and
 * its memory, with no page left to stop it from.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { RunnerRequestParams } from "@perch/events";
import { childEnv } from "./env.ts";
import type { RunnerServices } from "./handlers.ts";
import { asUser, isolation, type RunAs } from "./identity.ts";
import { processesIn } from "./ports.ts";
import { projectDir, worktreesDir } from "./projects.ts";

export async function endProject(
  root: string,
  services: Pick<RunnerServices, "ptys" | "sessions" | "previews" | "mcp">,
  params: RunnerRequestParams<"project.remove">,
): Promise<void> {
  const dir = projectDir(root, params.workspace_id, params.project);
  // One that cannot be ended does not keep the project here.
  await Promise.allSettled([
    services.previews.stop(params),
    services.ptys.endIn(dir, params.user_id),
    services.sessions.endProject(params.project, dir),
    services.mcp.endProject(params.project),
  ]);
  // Again while there are any: one may have started another in the meantime.
  for (let turn = 0; turn < 3; turn++) {
    const left = processesIn([dir, worktreesDir(dir)]);
    if (left.length === 0) return;
    await kill(left);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Each as whoever it runs as, never as root on a hosted runner: which directory a process is in is
 * its own doing, and it may be another one by the time the signal arrives.
 */
async function kill(pids: readonly number[]): Promise<void> {
  const members = isolation();
  if (!members) {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    return;
  }
  const accounts = new Set<RunAs>();
  for (const pid of pids) {
    const uid = lstatSync(join("/proc", String(pid)), { throwIfNoEntry: false })?.uid;
    const who = uid === undefined ? undefined : members.whoIs(uid);
    if (who !== undefined) accounts.add(who);
  }
  await Promise.all(
    [...accounts].map(async (who) => {
      const argv = ["sh", "-c", 'kill -KILL "$@"', "sh", ...pids.map(String)];
      const run = asUser(who, argv, childEnv());
      await Bun.spawn(run.argv, { env: run.env, stdio: ["ignore", "ignore", "ignore"] }).exited;
    }),
  );
}
