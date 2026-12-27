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
import { errorText } from "@perch/db";
import {
  type RunnerLink,
  type WorktreeStatusResult,
  worktreeCommitResultSchema,
  worktreeStatusResultSchema,
} from "@perch/events";
import type { ActorContext } from "../auth/authorize.ts";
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

/** A session's own worktree, and whom its runner is asked as. */
export type WorktreeAt = { project: Project; link: RunnerLink; userId: string; branch: string };

const at = ({ project, userId, branch }: WorktreeAt) => ({
  workspace_id: project.workspaceId,
  user_id: userId,
  project: project.id,
  branch,
});

/**
 * What a commit of everything in a branch's worktree would hold, and what the secrets scan says of it
 * (ADR-0213: every commit Perch makes in a worktree starts here, so there is one scan, and one size
 * above which nothing is read and nothing committed). `since` reads what the whole branch would bring
 * instead: from where it left the first of these branches, with the commits the agent made itself.
 */
export async function readWork(
  deps: Pick<KeepWorkDeps, "policy">,
  where: WorktreeAt,
  input: { since?: string[]; subject: { type: "user" | "bot"; id: string }; by: ActorContext },
): Promise<{ status: WorktreeStatusResult; secrets: { name: string; path: string }[] }> {
  const { project, link } = where;
  const status = worktreeStatusResultSchema.parse(
    await runnerCall(link, "worktree.status", {
      ...at(where),
      diff: true,
      ...(input.since ? { since: input.since } : {}),
    }),
  );
  if (!status.own || !status.diff) return { status, secrets: [] };
  const scope = { workspaceId: project.workspaceId, project };
  const secrets = await deps.policy.secretsIn(scope, status.diff);
  if (secrets.length > 0) {
    await deps.policy.violated(
      { ...scope, subject: input.subject },
      { kind: "fs.write", path: secrets[0]?.path ?? "" },
      { allow: false, rule: "secrets.scan", reason: `${secrets.length} found` },
      input.by,
    );
  }
  return { status, secrets };
}

/** Commits what `readWork` read, and nothing that was written since. */
export async function commitRead(
  where: WorktreeAt,
  tree: string,
  message: string,
  author: { name: string; email: string } | null,
): Promise<{ commit: string; branch: string }> {
  return worktreeCommitResultSchema.parse(
    await runnerCall(where.link, "worktree.commit", {
      ...at(where),
      tree,
      message,
      ...(author ? { author } : {}),
    }),
  );
}

/** How often a commit reads the files again because somebody was writing them, before it says so. */
export const READS = 3;

/** Whether the runner will not commit because the files are no longer the ones that were read. */
export function changedSince(error: unknown): boolean {
  return error instanceof PerchError && error.details?.reason === "file_changed";
}

type KeepInput = { session: CodingSession; project: Project; link: RunnerLink };

export async function keepWork(deps: KeepWorkDeps, input: KeepInput): Promise<KeptWork> {
  for (let read = 1; ; read++) {
    const kept = await keepOnce(deps, input, read === READS);
    if (kept) return kept;
  }
}

/** Null when something was written while it was read, and there is still a try left. */
async function keepOnce(
  deps: KeepWorkDeps,
  input: KeepInput,
  last: boolean,
): Promise<KeptWork | null> {
  const { session, project, link } = input;
  const branch = session.worktree;
  if (!branch) return { kind: "nothing" };
  const where = { project, link, userId: runsAs(session, link), branch };
  const left = (reason: WorkItemUncommitted["reason"], detail: string) =>
    leftIn(project.id, branch, reason, detail);
  let read: Awaited<ReturnType<typeof readWork>>;
  try {
    const subject = { type: "user" as const, id: session.userId };
    read = await readWork(deps, where, { subject, by: SYSTEM });
  } catch (error) {
    return leftBy(error, project.id, branch);
  }
  const { status, secrets } = read;
  // Only the branch's own directory: somebody looking at the branch in the project's has their own
  // changes there, and they are theirs to commit.
  if (!status.own || status.changed === 0) return { kind: "nothing" };
  if (secrets.length > 0) {
    return left("secret", [...new Set(secrets.map((one) => one.path))].slice(0, 5).join(", "));
  }

  const owner = await findUserById(deps.db, session.userId);
  try {
    const made = await commitRead(
      where,
      status.tree ?? "",
      session.title?.trim() || `What an agent wrote on ${branch}`,
      owner && { name: owner.name || owner.handle, email: owner.email },
    );
    return { kind: "committed", branch: made.branch, commit: made.commit };
  } catch (error) {
    if (!last && changedSince(error)) return null;
    return left("refused", said(error));
  }
}

function said(error: unknown): string {
  if (error instanceof PerchError && error.details?.reason === "method_not_found") {
    return "its runner is older than this Perch; update it";
  }
  const text = errorText(error);
  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
}
