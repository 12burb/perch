/**
 * What an agent wrote and did not commit (ADR-0202).
 *
 * An agent edits files and stops; whether it commits is up to it. In a worktree of its own that work
 * is in that directory and nowhere else, and the directory goes back when the item is closed. So the
 * changes are committed to the branch there: after every round of an item's session, and once more
 * before any worktree is given back. The gate is the one shipping has (task 2.12): nothing is
 * committed before it has been read for secrets, and only what was read is committed.
 *
 * What may not be committed stays where it is, and whoever asked is told why and where.
 */
import type { CodingSession, Db, Project, WorkItemUncommitted } from "@perch/db";
import {
  type RunnerLink,
  worktreeCommitResultSchema,
  worktreeStatusResultSchema,
} from "@perch/events";
import { PerchError } from "../errors.ts";
import { findUserById } from "../repos/users.ts";
import type { PolicyService } from "./policy.ts";
import { runnerCall } from "./runners.ts";
import { runsAs } from "./session-owner.ts";

export type KeepWorkDeps = {
  db: Db;
  policy: Pick<PolicyService, "secretsIn" | "violated">;
};

/** How it went: there was nothing, it is on a branch now, or it is only where the agent left it. */
export type KeptWork =
  | { kind: "nothing" }
  | { kind: "committed"; branch: string; commit: string }
  | ({ kind: "left" } & WorkItemUncommitted);

const SYSTEM = { actor: { type: "system" as const }, meta: {} };

/**
 * Where a branch's worktree is from the project's directory, which is where a terminal opens: the
 * runner's rule for the name (`worktreePath`), so that it can be said of a runner that is away.
 */
export function worktreeFrom(projectId: string, branch: string): string {
  return `../${projectId}.worktrees/${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
}

function leftIn(
  projectId: string,
  branch: string,
  reason: WorkItemUncommitted["reason"],
  detail: string,
): KeptWork {
  return { kind: "left", branch, path: worktreeFrom(projectId, branch), reason, detail };
}

/**
 * Work that stays because of an error: the runner looked and something is in the way (conflicts
 * nobody has resolved, commits on no branch), or nobody could look, and nothing is known.
 */
export function leftBy(error: unknown, projectId: string, branch: string): KeptWork {
  const answered = error instanceof PerchError && error.code === "validation";
  return leftIn(projectId, branch, answered ? "refused" : "runner", said(error));
}

export async function keepWork(
  deps: KeepWorkDeps,
  input: { session: CodingSession; project: Project; link: RunnerLink },
): Promise<KeptWork> {
  const { session, project, link } = input;
  const branch = session.worktree;
  if (!branch) return { kind: "nothing" };
  const base = {
    workspace_id: project.workspaceId,
    user_id: runsAs(session, link),
    project: project.id,
    branch,
  };
  const left = (reason: WorkItemUncommitted["reason"], detail: string) =>
    leftIn(project.id, branch, reason, detail);
  let status: ReturnType<typeof worktreeStatusResultSchema.parse>;
  try {
    status = worktreeStatusResultSchema.parse(
      await runnerCall(link, "worktree.status", { ...base, diff: true }),
    );
  } catch (error) {
    return leftBy(error, project.id, branch);
  }
  // Only the branch's own directory: somebody looking at the branch in the project's has their own
  // changes there, and they are theirs to commit.
  if (!status.own || status.changed === 0) return { kind: "nothing" };

  const scope = { workspaceId: project.workspaceId, project };
  const found = await deps.policy.secretsIn(scope, status.diff ?? "");
  if (found.length > 0) {
    const first = found[0];
    await deps.policy.violated(
      { ...scope, subject: { type: "user", id: session.userId } },
      { kind: "fs.write", path: first?.path ?? "" },
      { allow: false, rule: "secrets.scan", reason: `${found.length} found` },
      SYSTEM,
    );
    return left("secret", [...new Set(found.map((one) => one.path))].slice(0, 5).join(", "));
  }

  const owner = await findUserById(deps.db, session.userId);
  try {
    const made = worktreeCommitResultSchema.parse(
      await runnerCall(link, "worktree.commit", {
        ...base,
        tree: status.tree ?? "",
        message: session.title?.trim() || `What an agent wrote on ${branch}`,
        ...(owner ? { author: { name: owner.name || owner.handle, email: owner.email } } : {}),
      }),
    );
    return { kind: "committed", branch: made.branch, commit: made.commit };
  } catch (error) {
    return left("refused", said(error));
  }
}

function said(error: unknown): string {
  if (error instanceof PerchError && error.details?.reason === "method_not_found") {
    return "its runner is older than this Perch; update it";
  }
  const text = error instanceof Error ? error.message : String(error);
  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
}
