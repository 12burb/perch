/**
 * Shipping a change (spec §5.1 "git panel: … Open PR", §10's Phase 3 exit "`@dawn fix X` from chat
 * ships a diff card and a PR"; task 3.7).
 *
 * The Git panel does this in four presses — branch, commit, push, Open PR — and each one is its own
 * endpoint, because a person wants to stop between them. An agent bot has nobody to press anything,
 * so the same steps run here in one go, for the worktree its session worked in and no other
 * directory (ADR-0203): the project's own is everybody's, and what is in it is not the bot's to
 * commit.
 *
 * The gates are the same gates. Nothing is committed before it has been read for secrets (task
 * 2.12): history is the one place a key cannot be taken back out of, and an agent writing the file
 * is no reason to skip the check. A push is checked against the workspace's policy (task 2.11)
 * exactly as a person's would be. The push credential is minted for that one push and never
 * reaches the runner's disk or a log line (AGENTS.md §1.6).
 */
import type { Project } from "@perch/db";
import {
  type GitCommitResult,
  gitChangeResultSchema,
  gitCommitBranchResultSchema,
  gitCommitResultSchema,
  gitDiffResultSchema,
  gitStatusResultSchema,
  type RunnerLink,
} from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { ConnectionsService } from "./connections.ts";
import type { PolicyOverride, PolicyService } from "./policy.ts";
import { type PreflightResult, type PreflightService, whatFailed } from "./preflight.ts";
import {
  createPullRequest,
  type PullRequest,
  type PushCredential,
  pushCredentials,
  pushOn,
} from "./pull-requests.ts";
import { runnerCall } from "./runners.ts";

/** What a session left in its worktree, and whose name it is committed under. */
export type WorkInput = {
  project: Project;
  link: RunnerLink;
  /** Whom it runs as on the runner: a person, or a bot. */
  userId: string;
  /** The session's branch, which its worktree is named for. */
  branch: string;
  author: { name: string; email: string };
  message: string;
  by: ActorContext;
};

export type Work = {
  /** What the branch changes: since the remote last had it, or since it left the default branch. */
  files: number;
  additions: number;
  deletions: number;
  /** The commit made just now; null when the worktree had nothing left to commit. */
  commit: string | null;
  /** Why it was not committed, when it was not. */
  refused: string | null;
};

/** The longest diff that is read for secrets; one that is not read is not committed either. */
const MAX_DIFF_BYTES = 4_000_000;

/**
 * Puts what a session left in its worktree on its branch: everything the branch would bring is read
 * for secrets, what the agent committed itself included, and then what is not committed yet is.
 */
export async function commitWork(
  deps: { policy: Pick<PolicyService, "secretsIn" | "violated"> },
  input: WorkInput,
): Promise<Work> {
  for (let read = 1; ; read++) {
    try {
      return await commitOnce(deps, input);
    } catch (error) {
      // Something is still being written there: nobody has read that, so nobody commits it.
      if (!changedSince(error)) throw error;
      if (read < READS) continue;
      const refused = "its files kept changing while they were read, so nothing was committed";
      return { files: 0, additions: 0, deletions: 0, commit: null, refused };
    }
  }
}

async function commitOnce(
  deps: { policy: Pick<PolicyService, "secretsIn" | "violated"> },
  input: WorkInput,
): Promise<Work> {
  const { project, link, branch } = input;
  const base = {
    workspace_id: project.workspaceId,
    user_id: input.userId,
    project: project.id,
  };
  const { tracking } = gitStatusResultSchema.parse(
    await runnerCall(link, "git.status", { ...base, worktree: branch }),
  );
  const against = async (ref: string) =>
    gitDiffResultSchema.parse(
      await runnerCall(link, "git.diff", {
        ...base,
        ref,
        merge_base: true,
        max_bytes: MAX_DIFF_BYTES,
        read: true,
        worktree: branch,
      }),
    );
  const none = { files: 0, additions: 0, deletions: 0, commit: null };
  let change: Awaited<ReturnType<typeof against>>;
  try {
    // What the remote has of this branch went through here already. A remote that has forgotten it
    // (merged, and deleted there) leaves the default branch to compare with.
    const pushed = `origin/${branch}`;
    change =
      tracking === pushed
        ? await against(pushed).catch(() => against(project.defaultBranch))
        : await against(project.defaultBranch);
  } catch (error) {
    if (!(error instanceof PerchError) || error.code !== "validation") throw error;
    return {
      ...none,
      refused: `${error.message}, so it could not be checked and is not committed`,
    };
  }

  // Task 2.12: the last gate before a key reaches history.
  const scope = { workspaceId: project.workspaceId, project };
  const found = await deps.policy.secretsIn(scope, change.diff);
  if (found.length > 0) {
    const { actor } = input.by;
    await deps.policy.violated(
      {
        ...scope,
        subject: {
          type: actor.type === "bot" ? "bot" : "user",
          id: actor.type === "bot" ? actor.id : input.userId,
        },
      },
      { kind: "fs.write", path: found[0]?.path ?? "" },
      { allow: false, rule: "secrets.scan", reason: `${found.length} found` },
      input.by,
    );
    const what =
      found.length === 1
        ? `${found[0]?.name} is in ${found[0]?.path}`
        : `${found.length} things that look like credentials are in this change`;
    return { ...none, refused: `${what}, so nothing was committed` };
  }

  const total = (of: "additions" | "deletions") =>
    change.files.reduce((sum, file) => sum + file[of], 0);
  return {
    files: change.files.length,
    additions: total("additions"),
    deletions: total("deletions"),
    commit: await commitBranch(input, base, change.tree),
    refused: null,
  };
}

async function commitBranch(
  input: WorkInput,
  base: { workspace_id: string; user_id: string; project: string },
  tree: string | undefined,
): Promise<string | null> {
  try {
    const raw = await runnerCall(input.link, "git.commit_branch", {
      ...base,
      branch: input.branch,
      message: input.message,
      author: input.author,
      ...(tree ? { tree } : {}),
    });
    return gitCommitBranchResultSchema.parse(raw).commit;
  } catch (error) {
    throw outdated(error, "commit a session's own directory");
  }
}

export type ShipDeps = {
  policy: Pick<PolicyService, "secretsIn" | "violated" | "enforce">;
  preflight: Pick<PreflightService, "gate">;
  connections: ConnectionsService;
  log: Logger;
};

export type ShipInput = WorkInput & {
  /** Without one, the work is committed on its branch and left for somebody to push. */
  connectionId?: string | undefined;
  /** False leaves the work on its branch, for somebody to take from there. */
  push?: boolean;
  /** What to open the pull request with; null when the branch is one's already. */
  pullRequest: { title: string; body?: string | undefined } | null;
  /**
   * Whether a machine that is not given the connection's token may push with its own git sign-in:
   * for its owner, who asked, as Open PR does. Never for a bot, which anybody may have asked.
   */
  signIn?: boolean;
};

export type Shipped = {
  /** How many files the branch changes. Zero means there was nothing to ship. */
  changed: number;
  branch: string;
  commit: string | null;
  pushed: boolean;
  pullRequest: PullRequest | null;
  /** Why it stopped where it did, when it stopped short of a pull request. */
  note: string | null;
  /** Whether that was before the commit, so that the work is still only in the worktree. */
  refused: boolean;
};

/** A branch name a git will take: what somebody asked, with everything else turned into a dash. */
export function branchName(prefix: string, said: string): string {
  const slug = said
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${prefix}/${slug || "change"}`;
}

/**
 * Scan, commit, push, open the pull request — stopping at the first step that has nothing to do,
 * and saying which one that was. A project with no repository or no connection still gets its
 * commit; what it does not get is a link, and the card says so rather than pretending. A branch
 * that was shipped before gets the new commit, and its pull request is the one it has.
 */
export async function ship(deps: ShipDeps, input: ShipInput): Promise<Shipped> {
  const work = await commitWork(deps, input);
  const out: Shipped = {
    changed: work.files,
    branch: input.branch,
    commit: work.commit,
    pushed: false,
    pullRequest: null,
    note: work.refused,
    refused: work.refused !== null,
  };
  if (out.refused) return out;
  if (work.files === 0 && work.commit === null) return { ...out, note: "nothing changed" };
  if (input.push === false) {
    return {
      ...out,
      note: `on its branch and not pushed, as this bot is set up; git merge ${out.branch} in the project's terminal brings it in`,
    };
  }
  let checked: PreflightResult | null;
  let credentials: PushCredential[];
  try {
    credentials = (await pushCredentials(deps, input)).filter((one) => one || input.signIn);
    if (credentials.length === 0) {
      return { ...out, note: "committed on its branch; no connection to push with" };
    }
    if (!input.project.repoUrl) {
      return { ...out, note: "committed on its branch; this project has no repository" };
    }
    await deps.policy.enforce(
      { workspaceId: input.project.workspaceId, project: input.project },
      { kind: "git.push", branch: out.branch },
      input.by,
    );
    checked = await deps.preflight.gate(input);
  } catch (error) {
    // The project's own checks stop it, or a connection that is not for this repository's host or
    // not for this runner: the work is on its branch, and whoever reads the card takes it on.
    if (!(error instanceof PerchError)) throw error;
    if (!["conflict", "validation", "forbidden"].includes(error.code)) throw error;
    return { ...out, note: `committed on its branch, not pushed: ${error.message}` };
  }
  const pushed = await pushOn(credentials, {
    project: input.project,
    link: input.link,
    userId: input.userId,
    branch: out.branch,
  });
  out.pushed = true;
  out.branch = pushed.branch;
  if (checked && !checked.passed) out.note = `preflight found something: ${whatFailed(checked)}`;
  const say = (note: string) => ({ ...out, note: [note, out.note].filter(Boolean).join("\n") });
  if (!input.pullRequest) return out;
  if (!input.connectionId) return say("pushed; no connection to open a pull request with");

  try {
    out.pullRequest = await createPullRequest(deps, {
      project: input.project,
      userId: input.userId,
      connectionId: input.connectionId,
      title: input.pullRequest.title,
      ...(input.pullRequest.body ? { body: input.pullRequest.body } : {}),
      head: out.branch,
    });
    return out;
  } catch (error) {
    // The work is pushed either way; a provider that would not open the PR is worth saying, not
    // worth losing the branch over.
    const said = error instanceof Error ? error.message : String(error);
    deps.log.warn({ err: error, projectId: input.project.id }, "a shipped branch got no PR");
    return say(`pushed, but the pull request did not open: ${said}`);
  }
}

/** How often a commit reads the files again because somebody was writing them, before it says so. */
const READS = 3;

/** Whether the runner will not commit because the files are no longer the ones that were read. */
function changedSince(error: unknown): boolean {
  return error instanceof PerchError && error.details?.reason === "file_changed";
}

/** An answer from before the runner had the method, as what to do about it. */
function outdated(error: unknown, what: string): unknown {
  if (!(error instanceof PerchError) || error.details?.reason !== "method_not_found") return error;
  return PerchError.conflict(
    `this project's runner is older than Perch and cannot ${what}; update the runner and ask again`,
    { reason: "runner_outdated" },
  );
}

/** What a scan stopped, and the change it was about: an admin lets exactly that one past. */
export type CommitOverride = PolicyOverride & { change: string };

/**
 * A commit in the project's own directory, read before it is made (tasks 1.20, 2.12). The runner says
 * what the commit would bring and gives it a name, and commits only that (ADR-0227): how a file is
 * called, staged or marked makes no difference to what is read, and what is written in between is
 * read again.
 */
export async function commitRead(
  deps: { policy: Pick<PolicyService, "secretsIn" | "scansSecrets" | "violated" | "overridden"> },
  input: {
    project: Project;
    link: RunnerLink;
    userId: string;
    author: { name: string; email: string };
    message: string;
    paths?: readonly string[] | undefined;
    override?: CommitOverride | undefined;
    by: ActorContext;
  },
): Promise<GitCommitResult> {
  const { project, link } = input;
  const scope = {
    workspaceId: project.workspaceId,
    project,
    subject: { type: "user" as const, id: input.userId },
  };
  const base = {
    workspace_id: project.workspaceId,
    user_id: input.userId,
    project: project.id,
    ...(input.paths?.length ? { paths: [...input.paths] } : {}),
  };
  const commit = async (change?: string) =>
    gitCommitResultSchema.parse(
      await runnerCall(link, "git.commit", {
        ...base,
        message: input.message,
        ...(change ? { change } : {}),
        // Who committed is the member, not the runner's git config (ADR-0070).
        author: input.author,
      }),
    );
  if (!(await deps.policy.scansSecrets(scope))) return commit();
  for (let read = 1; ; read++) {
    const { change, diff } = await readChange(link, base);
    const found = await deps.policy.secretsIn(scope, diff);
    if (found.length > 0) {
      const request = { kind: "fs.write" as const, path: found[0]?.path ?? "" };
      const decision = {
        allow: false as const,
        rule: "secrets.scan",
        reason: `${found.length} found`,
      };
      if (input.override?.change !== change) {
        await deps.policy.violated(scope, request, decision, input.by);
        throw new PerchError(
          "policy_violation",
          found.length === 1
            ? `${found[0]?.name} is in ${found[0]?.path}`
            : `${found.length} things that look like credentials are in this change`,
          { rule: decision.rule, findings: found, change },
        );
      }
      await deps.policy.overridden(scope, request, decision, input.override, input.by);
    }
    try {
      return await commit(change);
    } catch (error) {
      if (!changedSince(error) || read === READS) throw error;
    }
  }
}

/** Everything a commit would bring, put together from the parts the runner sends it in. */
async function readChange(
  link: RunnerLink,
  base: { workspace_id: string; user_id: string; project: string; paths?: string[] },
): Promise<{ change: string; diff: string }> {
  const parts: string[] = [];
  let change: string | undefined;
  let from: number | null = 0;
  while (from !== null) {
    let raw: unknown;
    try {
      raw = await runnerCall(link, "git.change", { ...base, ...(change ? { change, from } : {}) });
    } catch (error) {
      throw outdated(error, "say what a commit would bring");
    }
    const part = gitChangeResultSchema.parse(raw);
    change = part.change;
    parts.push(part.diff);
    from = part.next;
  }
  return { change: change ?? "", diff: parts.join("") };
}
