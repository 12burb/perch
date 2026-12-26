/**
 * git.* and worktree.* on a runner (spec §7.6, task 1.5): status, diff, commit, push, branch, and
 * worktrees for a project, through simple-git for reads and commits and a direct `git` spawn for
 * pushes (credentials the same way a clone gets them: helper or key file, never argv). Every write
 * goes through the policy hook.
 */
import { existsSync, lstatSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  BRANCH_NAME,
  JSON_RPC_ERRORS,
  type RunnerRequestParams,
  RunnerRpcError,
  splitPatches,
} from "@perch/events";
import { type CommitResult, type SimpleGit, simpleGit } from "simple-git";
import { diffRange, repoDir } from "./checkpoints.ts";
import {
  assertPushRemote,
  type RemoteOrigin,
  recordedOrigin,
  recordOrigin,
  riskyTransportConfig,
  runnerStateDir,
} from "./git-auth.ts";
import {
  assertRealDir,
  asUserFs,
  asUserGit,
  CREDENTIALED_GIT,
  prepareWorktreesDir,
  type RunAs,
  userTempDir,
} from "./identity.ts";
import type { Notify } from "./notify.ts";
import { realish } from "./paths.ts";
import { enforce, type RunnerPolicy } from "./policy.ts";
import { cloneEnv, gitAuth, projectDir, runGit, worktreesDir } from "./projects.ts";

export type GitOptions = {
  root: string;
  policy: RunnerPolicy;
  /** git push budget. */
  pushTimeoutMs?: number;
  /** Where fs.changed goes after a restore or an applied patch (task 1.13). */
  notify?: Notify;
};

function dirOf(options: GitOptions, params: { workspace_id: string; project: string }): string {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  if (!existsSync(join(dir, ".git")))
    throw new Error("project is not a git repository on this runner");
  return dir;
}

/** simple-git in a directory, as the member who asked (ADR-0171). */
function gitAt(dir: string, user: RunAs, env: Record<string, string> = {}): SimpleGit {
  const run = asUserGit(user, cloneEnv(process.env, env), dir);
  return simpleGit({ baseDir: dir, ...run.options }).env(run.env);
}

/**
 * Who a commit is by, as environment rather than as config. A runner is a fresh container with no
 * `user.email` in it, so anything that writes a commit has to carry an identity or git refuses —
 * and a rebase writes commits too, which is what task 3.15 learned the hard way.
 */
function identity(author?: { name: string; email: string }): Record<string, string> {
  const who = author ?? {
    name: process.env.GIT_AUTHOR_NAME ?? "Perch",
    email: process.env.GIT_AUTHOR_EMAIL ?? "noreply@perch.local",
  };
  return {
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email,
  };
}

export async function gitStatus(options: GitOptions, params: RunnerRequestParams<"git.status">) {
  const dir = params.worktree ? repoDir(options.root, params) : dirOf(options, params);
  const status = await gitAt(dir, params.user_id).status();
  return {
    branch: status.current,
    tracking: status.tracking,
    ahead: status.ahead,
    behind: status.behind,
    clean: status.isClean(),
    files: status.files.map((file) => ({
      path: file.path,
      index: file.index,
      workingTree: file.working_dir,
    })),
  };
}

/**
 * Without a ref: the working tree against HEAD, tracked files only (the index on an unborn
 * branch). With `ref`: the working tree as it is now — untracked files included, ignores honored —
 * against that ref; with `to` as well, one ref against another (task 1.13, ADR-0079).
 */
export async function gitDiff(options: GitOptions, params: RunnerRequestParams<"git.diff">) {
  if (params.ref) {
    return diffRange(options, {
      workspace_id: params.workspace_id,
      project: params.project,
      user_id: params.user_id,
      from: params.ref,
      ...(params.to ? { to: params.to } : {}),
      ...(params.worktree ? { worktree: params.worktree } : {}),
      ...(params.merge_base ? { mergeBase: true } : {}),
      ...(params.max_bytes ? { maxBytes: params.max_bytes } : {}),
    });
  }
  const git = gitAt(dirOf(options, params), params.user_id);
  let diff: string;
  let files: { path: string; additions: number; deletions: number; binary: boolean }[];
  try {
    diff = await git.diff(["HEAD"]);
    const summary = await git.diffSummary(["HEAD"]);
    files = summary.files.map((file) => ({
      path: file.file,
      additions: "insertions" in file ? file.insertions : 0,
      deletions: "deletions" in file ? file.deletions : 0,
      binary: file.binary,
    }));
  } catch {
    diff = await git.diff();
    const summary = await git.diffSummary();
    files = summary.files.map((file) => ({
      path: file.file,
      additions: "insertions" in file ? file.insertions : 0,
      deletions: "deletions" in file ? file.deletions : 0,
      binary: file.binary,
    }));
  }
  return { diff, files, patches: splitPatches(diff) };
}

/** The protocol's rule for a branch name (ADR-0164), applied again where argv is built. */
export function assertBranchName(name: string): void {
  if (!BRANCH_NAME.test(name)) throw new Error(`not a branch name: ${name}`);
}

export async function gitCommit(options: GitOptions, params: RunnerRequestParams<"git.commit">) {
  const dir = dirOf(options, params);
  enforce(options.policy, {
    kind: "git.commit",
    project: params.project,
    paths: params.paths ?? [],
  });
  const git = gitAt(dir, params.user_id, identity(params.author ?? undefined));
  const result = params.paths?.length
    ? await commitOnly(git, params.message, params.paths)
    : await commitAll(git, params.message);
  if (!result.commit) throw new Error("nothing to commit");
  return committed(result);
}

function committed(result: CommitResult) {
  return {
    commit: result.commit,
    branch: result.branch,
    summary: {
      changes: result.summary.changes,
      insertions: result.summary.insertions,
      deletions: result.summary.deletions,
    },
  };
}

async function commitAll(git: SimpleGit, message: string): Promise<CommitResult> {
  await git.add(["-A", "--", "."]);
  return git.commit(message);
}

/**
 * These files and no others (ADR-0087): somebody else's `git add`, an agent's as often as not, stays
 * staged and out of this commit. A path is a path, never an option (`--force` would stage what
 * .gitignore hides, past the secrets scan that only sees what git status shows; ADR-0164) and never
 * a pattern, which would take files nobody named.
 */
async function commitOnly(
  git: SimpleGit,
  message: string,
  paths: readonly string[],
): Promise<CommitResult> {
  const literal = (path: string) => `:(literal)${path}`;
  const status = await git.status();
  // `git status` tells a staged rename as one row under the new name; the old one goes with it.
  const from = status.renamed.filter((one) => paths.includes(one.to));
  // A file whose removal is staged is in neither place `git add` looks; the commit finds it in HEAD.
  const removed = new Set(status.files.filter((one) => one.index === "D").map((one) => one.path));
  const add = paths.filter((path) => !removed.has(path));
  if (add.length > 0) await git.add(["--", ...add.map(literal)]);
  const only = [...paths, ...from.map((one) => one.from)].map(literal);
  try {
    return await git.commit(message, ["--only", "--", ...only]);
  } catch (error) {
    const going = /partial commit during a ([\w-]+)/.exec(String(error))?.[1];
    if (!going) throw error;
    throw new Error(
      `a ${going} is under way, and git commits one only as a whole: commit everything, or finish it in the terminal`,
    );
  }
}

/**
 * Everything a branch's worktree holds, committed on that branch (ADR-0203): what a session left
 * behind, wherever nobody is there to press Commit. Never the project's own directory, and never a
 * branch the agent moved the worktree to, which could be anybody's.
 */
export async function gitCommitBranch(
  options: GitOptions,
  params: RunnerRequestParams<"git.commit_branch">,
): Promise<{ commit: string | null }> {
  const dir = repoDir(options.root, { ...params, worktree: params.branch });
  enforce(options.policy, { kind: "git.commit", project: params.project, paths: [] });
  const git = gitAt(dir, params.user_id, identity(params.author));
  const status = await git.status();
  if (status.detached || status.current !== params.branch) {
    throw new RunnerRpcError(
      JSON_RPC_ERRORS.invalidParams,
      `the worktree of ${params.branch} is on ${status.detached ? "no branch" : status.current} now; switch it back to ${params.branch} first`,
    );
  }
  if (status.conflicted.length > 0) {
    throw new RunnerRpcError(
      JSON_RPC_ERRORS.invalidParams,
      `${status.conflicted.join(", ")} still ${status.conflicted.length === 1 ? "has a conflict" : "have conflicts"} to settle`,
    );
  }
  if (status.isClean()) return { commit: null };
  const { commit } = await commitAll(git, params.message);
  return { commit: commit || null };
}

/**
 * Before a credentialed push (ADR-0171): where it would really go — `origin`'s push URL with every
 * rewrite applied — must be the credential's own transport on the host the project was cloned from
 * (recorded then; a project never cloned here records its first credentialed push's host), and the
 * repository's own config must not reroute or re-trust the transport. Read as the account that will
 * push, with the configuration it will push with.
 */
async function checkPushRemote(
  options: GitOptions,
  params: RunnerRequestParams<"git.push">,
  dir: string,
  who: RunAs,
): Promise<RemoteOrigin> {
  const auth = params.auth;
  if (!auth) throw new Error("only a credentialed push is checked");
  const read = (args: string[]) =>
    runGit(args, { cwd: dir, env: cloneEnv(process.env, {}), timeoutMs: 30_000, user: who });
  // All of them: git pushes to every `pushurl` a remote has, not only the first.
  const [pushUrl = "", ...others] = (await read(["remote", "get-url", "--push", "--all", "origin"]))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const state = runnerStateDir(options.root);
  const recorded = recordedOrigin(state, params.workspace_id, params.project);
  const origin = assertPushRemote(auth, pushUrl, recorded);
  for (const other of others) assertPushRemote(auth, other, recorded ?? origin);
  const risky = riskyTransportConfig(await read(["config", "--show-scope", "--list"]));
  if (risky.length > 0) {
    throw new RunnerRpcError(
      JSON_RPC_ERRORS.invalidParams,
      `this repository's own config changes how git reaches its remote (${risky.join(", ")}); a credential is not sent through it`,
    );
  }
  if (!recorded) recordOrigin(state, params.workspace_id, params.project, origin);
  return origin;
}

export async function gitPush(options: GitOptions, params: RunnerRequestParams<"git.push">) {
  const dir = dirOf(options, params);
  const git = gitAt(dir, params.user_id);
  const branch = params.branch ?? (await git.revparse(["--abbrev-ref", "HEAD"])).trim();
  if (!branch || branch === "HEAD") throw new Error("no branch to push (detached HEAD)");
  // A branch name, not a refspec and not an option: `+HEAD:refs/heads/main` or `--force` would
  // be a force push nothing above could see (ADR-0164).
  assertBranchName(branch);
  enforce(options.policy, { kind: "git.push", project: params.project, branch });
  let keyDir: string | null = null;
  // A push that holds a credential runs as the account nothing else runs as: git's environment and
  // the key file are readable by every process of the uid git runs as (ADR-0171).
  const who: RunAs = params.auth ? CREDENTIALED_GIT : params.user_id;
  const origin = params.auth ? await checkPushRemote(options, params, dir, who) : undefined;
  try {
    let keyFile: string | undefined;
    if (params.auth?.kind === "ssh") {
      const key = params.auth.privateKey;
      keyDir = userTempDir(who, "perch-key-", {
        id: { content: key.endsWith("\n") ? key : `${key}\n`, mode: 0o600 },
      });
      keyFile = join(keyDir, "id");
    }
    const auth = gitAuth(params.auth, keyFile, origin);
    const output = await runGit(
      [
        ...auth.config.flatMap((entry) => ["-c", entry]),
        "push",
        "--set-upstream",
        "--end-of-options",
        "origin",
        `refs/heads/${branch}:refs/heads/${branch}`,
      ],
      {
        cwd: dir,
        env: cloneEnv(process.env, auth.env),
        timeoutMs: options.pushTimeoutMs ?? 600_000,
        user: who,
      },
    );
    return { pushed: true as const, remote: "origin", branch, output };
  } finally {
    const scratch = keyDir;
    if (scratch) asUserFs(who, () => rmSync(scratch, { recursive: true, force: true }));
  }
}

export async function gitBranch(options: GitOptions, params: RunnerRequestParams<"git.branch">) {
  const dir = dirOf(options, params);
  const git = gitAt(dir, params.user_id);
  if (params.name) {
    // A name, never an option: `git checkout -f` resets the working tree (ADR-0164).
    assertBranchName(params.name);
    enforce(options.policy, { kind: "git.branch", project: params.project, branch: params.name });
    // A validated name cannot begin with a dash, so it is a name to git here too (checkout has no
    // `--end-of-options` in the git versions runners carry; `--` would make it a pathspec).
    if (params.create) await git.raw(["checkout", "-b", params.name]);
    else await git.raw(["checkout", params.name]);
  }
  const summary = await git.branchLocal();
  return {
    current: summary.detached ? null : summary.current || null,
    branches: summary.all,
    ...(params.name && params.create ? { created: true } : {}),
  };
}

/**
 * Where a branch's worktree lives: one directory beside the project, named for the branch with
 * everything a path could trip over flattened out. `perch/aviary-4/acp-fake` is a fine branch and
 * a bad directory name — so this is the one place that turns one into the other, and everything
 * that needs the directory (the runner's sessions among them) asks here rather than joining a
 * branch onto a path itself.
 */
export function worktreePath(
  root: string,
  workspaceId: string,
  projectId: string,
  branch: string,
): string {
  const safe = branch.replace(/[^A-Za-z0-9._-]+/g, "-");
  return join(worktreesDir(projectDir(root, workspaceId, projectId)), safe);
}

/**
 * The directory a branch's worktree is in, when there is one there; null when nothing is. The name
 * beside the project and the one in it are both names a member can take, so neither is followed
 * when it is a link: what it leads to is not this project's (ADR-0200). Whether git knows the
 * worktree is for whoever is about to rely on it to ask (`worktreeCreate`).
 */
export function worktreeAt(
  root: string,
  workspaceId: string,
  projectId: string,
  branch: string,
): string | null {
  const path = worktreePath(root, workspaceId, projectId, branch);
  for (const dir of [dirname(path), path]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return null;
    assertRealDir(dir);
  }
  return path;
}

/** One of the repository's worktrees, as `git worktree list` tells it. */
type ListedWorktree = { path: string; branch: string | null };

async function listWorktrees(git: SimpleGit): Promise<ListedWorktree[]> {
  const raw = await git.raw(["worktree", "list", "--porcelain"]);
  const out: ListedWorktree[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      out.push({ path: line.slice("worktree ".length).trim(), branch: null });
      continue;
    }
    const last = out.at(-1);
    if (last && line.startsWith("branch refs/heads/")) {
      last.branch = line.slice("branch refs/heads/".length).trim();
    }
  }
  return out;
}

/** A worktree beside the project (`<project>.worktrees/<branch>`), creating the branch from base. */
export async function worktreeCreate(
  options: GitOptions,
  params: RunnerRequestParams<"worktree.create">,
) {
  assertBranchName(params.branch);
  const dir = dirOf(options, params);
  enforce(options.policy, {
    kind: "worktree.create",
    project: params.project,
    branch: params.branch,
  });
  const git = gitAt(dir, params.user_id);
  const path = worktreePath(options.root, params.workspace_id, params.project, params.branch);
  // Asking twice is asking where it is (task 3.15): the merge queue needs the directory a branch
  // is checked out in, and making a second one for the same branch is what git would refuse.
  if (worktreeAt(options.root, params.workspace_id, params.project, params.branch)) {
    // Only git's own: a directory somebody made under that name is not a checkout of this project,
    // and a session sent there would be working on whatever it holds.
    const listed = (await listWorktrees(git)).find(
      (one) => relative(realish(one.path), realish(path)) === "",
    );
    if (!listed) {
      throw new Error(
        `${path} is in the way: it is not a worktree of this project; move it or remove it`,
      );
    }
    // Two branches can flatten to one directory name (`feat/x`, `feat-x`). The second one is told
    // so: handed the first one's checkout, its work would be committed to the wrong branch.
    if (
      listed.branch !== null &&
      listed.branch !== params.branch &&
      worktreePath(options.root, params.workspace_id, params.project, listed.branch) === path
    ) {
      throw new Error(
        `the worktree directory for ${params.branch} already holds the branch ${listed.branch}; rename one of them`,
      );
    }
    return { path, branch: params.branch };
  }
  prepareWorktreesDir(dirname(path));
  const existing = (await git.branchLocal()).all.includes(params.branch);
  const args = existing
    ? ["worktree", "add", "--end-of-options", path, params.branch]
    : [
        "worktree",
        "add",
        "-b",
        params.branch,
        "--end-of-options",
        path,
        ...(params.base ? [params.base] : []),
      ];
  await git.raw(args);
  return { path, branch: params.branch };
}

export async function worktreeRemove(
  options: GitOptions,
  params: RunnerRequestParams<"worktree.remove">,
) {
  const dir = dirOf(options, params);
  enforce(options.policy, {
    kind: "worktree.remove",
    project: params.project,
    branch: params.branch,
  });
  const path = worktreeAt(options.root, params.workspace_id, params.project, params.branch);
  if (!path) return { removed: false };
  try {
    await gitAt(dir, params.user_id).raw(["worktree", "remove", "--force", path]);
  } catch {
    // Something git would not remove, and so nothing Perch can say whose it is: it goes only if
    // the member could have removed it themselves (ADR-0200).
    asUserFs(params.user_id, () => rmSync(path, { recursive: true, force: true }));
    await gitAt(dir, params.user_id).raw(["worktree", "prune"]);
  }
  return { removed: true };
}

/** The directory a branch is checked out in, when one of this project's worktrees has it. */
async function worktreeFor(git: SimpleGit, branch: string): Promise<string | null> {
  return (await listWorktrees(git)).find((one) => one.branch === branch)?.path ?? null;
}

/**
 * Land a branch on another one (spec §5.7 "merge queue with rebase, conflict detection"; task
 * 3.15, ADR-0131).
 *
 * Rebase then fast-forward, both here, because a queue landing two branches has to do this as one
 * operation or the second one is racing the first. The rebase runs in the branch's own worktree
 * when it has one — git will not rebase a branch that is checked out somewhere else, and after
 * task 3.14 it usually is.
 *
 * A conflict is not an error: it is the answer, and the queue turns it into something the agent is
 * asked to fix.
 */
export async function gitMerge(options: GitOptions, params: RunnerRequestParams<"git.merge">) {
  // Both names reach `git rebase` and `git merge` as bare arguments: `--exec=…` there is a
  // command run past the policy, so they are names here or nothing (ADR-0164).
  assertBranchName(params.branch);
  if (params.into !== undefined) assertBranchName(params.into);
  const dir = dirOf(options, params);
  const git = gitAt(dir, params.user_id, identity());
  enforce(options.policy, { kind: "git.branch", project: params.project, branch: params.branch });
  const into = params.into ?? (await git.revparse(["--abbrev-ref", "HEAD"])).trim();
  if (!into || into === "HEAD")
    return { merged: false, reason: "no branch to land on (detached HEAD)" };
  assertBranchName(into);
  if (params.branch === into) return { merged: false, reason: "a branch cannot land on itself" };

  if (params.rebase !== false) {
    const where = (await worktreeFor(git, params.branch)) ?? dir;
    const rebase = gitAt(where, params.user_id, identity());
    const onSpot = where === dir;
    try {
      // In the project directory the branch is not checked out, so say which one to rebase.
      await rebase.raw(onSpot ? ["rebase", into, params.branch] : ["rebase", into]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await rebase.raw(["rebase", "--abort"]).catch(() => undefined);
      // Put the project directory back on `into` if the on-the-spot rebase left it detached.
      if (onSpot) await git.raw(["checkout", into]).catch(() => undefined);
      return { merged: false, conflict: true, reason };
    }
    if (onSpot) await git.raw(["checkout", into]).catch(() => undefined);
  }

  try {
    const head = await git.revparse(["--abbrev-ref", "HEAD"]);
    if (head.trim() !== into) await git.raw(["checkout", into]);
    await git.raw(["merge", "--ff-only", params.branch]);
  } catch (error) {
    return {
      merged: false,
      conflict: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return { merged: true, head: (await git.revparse(["HEAD"])).trim() };
}
