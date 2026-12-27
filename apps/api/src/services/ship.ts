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
  fsReadResultSchema,
  gitCommitBranchResultSchema,
  gitDiffResultSchema,
  gitStatusResultSchema,
  type RunnerLink,
} from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { ConnectionsService } from "./connections.ts";
import { type PolicyService, takes } from "./policy.ts";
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
    commit: await commitBranch(input, base),
    refused: null,
  };
}

async function commitBranch(
  input: WorkInput,
  base: { workspace_id: string; user_id: string; project: string },
): Promise<string | null> {
  try {
    const raw = await runnerCall(input.link, "git.commit_branch", {
      ...base,
      branch: input.branch,
      message: input.message,
      author: input.author,
    });
    return gitCommitBranchResultSchema.parse(raw).commit;
  } catch (error) {
    if (!(error instanceof PerchError) || error.details?.reason !== "method_not_found") throw error;
    throw PerchError.conflict(
      "this project's runner is older than Perch and cannot commit a session's own directory; update the runner and ask again",
      { reason: "runner_outdated" },
    );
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
  /** Somebody who wants no more of it: what is not on its way by then is not pushed. */
  stop?: AbortSignal;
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
  if (input.stop?.aborted) return { ...out, note: "committed on its branch, not pushed: stopped" };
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

/** When a commit takes everything: a new file big enough that reading it is not worth the wait. */
const SCAN_MAX_BYTES = 512 * 1024;
/** And how many new files it may bring before the scan stops reading them one by one. */
const SCAN_MAX_FILES = 200;

/**
 * Everything a commit is about to take, as one diff to read (task 2.12). `git diff` knows about
 * files git already knows about; a file the agent has just written is untracked, so its content is
 * added as if the whole thing were new — which, to history, it is. So is one that is staged in a
 * repository with no commit to compare it with. Files somebody named are all read, up to what the
 * runner gives of one (2 MB).
 */
export async function wholeChange(
  link: RunnerLink,
  input: { ws: string; userId: string; projectId: string; paths?: readonly string[] | undefined },
): Promise<string> {
  const base = { workspace_id: input.ws, user_id: input.userId, project: input.projectId };
  const tracked = gitDiffResultSchema.parse(await runnerCall(link, "git.diff", base));
  const status = gitStatusResultSchema.parse(await runnerCall(link, "git.status", base));
  const taken = takes(input.paths);
  const named = (input.paths?.length ?? 0) > 0;
  const diffed = new Set(tracked.files.map((file) => file.path));
  const fresh = status.files
    .filter((file) => file.index === "?" || (file.index === "A" && !diffed.has(file.path)))
    .filter((file) => taken(file.path))
    .slice(0, named ? undefined : SCAN_MAX_FILES);
  const parts = [tracked.diff];
  for (const file of fresh) {
    try {
      const read = fsReadResultSchema.parse(
        await runnerCall(link, "fs.read", { ...base, path: file.path }),
      );
      // A binary file has nothing to read, and a huge one is not worth the wait.
      if (read.encoding !== "utf8" || (!named && read.size > SCAN_MAX_BYTES)) continue;
      const body = read.content
        .split(/\r?\n/)
        .map((line) => `+${line}`)
        .join("\n");
      parts.push(`diff --git a/${file.path} b/${file.path}\n+++ b/${file.path}\n@@\n${body}`);
    } catch {
      // A file that cannot be read is one the commit will not take either.
    }
  }
  return parts.join("\n");
}
