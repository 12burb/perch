/**
 * git.* and worktree.* on a runner (spec §7.6, task 1.5): status, diff, commit, push, branch, and
 * worktrees for a project, through simple-git for reads and commits and a direct `git` spawn for
 * pushes (credentials the same way a clone gets them: helper or key file, never argv). Every write
 * goes through the policy hook.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  BRANCH_NAME,
  type FileDiff,
  type GitMergeResult,
  JSON_RPC_ERRORS,
  type RunnerRequestParams,
  RunnerRpcError,
  splitPatches,
  type WorktreeStatusResult,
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
import {
  literal,
  namedFiles,
  plain,
  refusal,
  some,
  treeOfHead,
  treeToCommit,
  whatIsAdded,
} from "./to-commit.ts";

export type GitOptions = {
  root: string;
  policy: RunnerPolicy;
  /** git push budget. */
  pushTimeoutMs?: number;
  /** Where fs.changed goes after a restore or an applied patch (task 1.13). */
  notify?: Notify;
  /** How much an answer that may be cut holds: bytes of a diff, and changed files (tests). */
  shown?: { diff: number; files: number };
};

/**
 * How much of a change is shown: 4 MB of diff as it is sent, which is in the answer twice, and as many
 * files as somebody might scroll through. Past that an answer comes near what one message can hold
 * (ADR-0216).
 */
const SHOWN = { diff: 4 * 1024 * 1024, files: 10_000 };

/**
 * A diff without the files that do not fit in one answer; those are still named in the summary beside
 * it. A file is there whole or not at all: half a patch neither reads nor applies.
 */
export function fitting(
  patches: FileDiff[],
  options: Pick<GitOptions, "shown">,
): { diff: string; patches: FileDiff[]; truncated: boolean } {
  let room = (options.shown ?? SHOWN).diff;
  const kept = patches.filter(({ patch }) => {
    if (patch.length > room) return false;
    // In bytes and escaped: a page of Chinese is three times its characters there.
    const size = Buffer.byteLength(JSON.stringify(patch));
    if (size > room) return false;
    room -= size;
    return true;
  });
  return {
    diff: kept.map((one) => one.patch).join(""),
    patches: kept,
    truncated: kept.length < patches.length,
  };
}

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
  const limit = params.cut ? (options.shown ?? SHOWN).files : undefined;
  return {
    branch: status.current,
    tracking: status.tracking,
    ahead: status.ahead,
    behind: status.behind,
    clean: status.isClean(),
    files: status.files.slice(0, limit).map((file) => ({
      path: file.path,
      index: file.index,
      workingTree: file.working_dir,
    })),
    ...(limit === undefined ? {} : { truncated: status.files.length > limit }),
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
      ...(params.cut ? { cut: true } : {}),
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
  const patches = splitPatches(diff);
  return { diff, files, patches, ...(params.cut ? fitting(patches, options) : {}) };
}

/** The protocol's rule for a branch name (ADR-0164), applied again where argv is built. */
export function assertBranchName(name: string): void {
  if (!BRANCH_NAME.test(name)) throw new Error(`not a branch name: ${name}`);
}

/** The most text one commit is read through for; more is what was installed or built. */
const CHANGE_LIMIT = 32 * 1024 * 1024;
/** How much of it goes in one answer: that is one message on a socket that closes on 16 MB. */
const CHANGE_PART = 2_000_000;

/** A merge that is being settled is committed whole or not at all, and git says so late. */
async function underWay(dir: string, user: RunAs): Promise<string | null> {
  for (const [ref, what] of [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
  ] as const) {
    if (await plain(dir, user, ["rev-parse", "-q", "--verify", ref]).catch(() => "")) return what;
  }
  return null;
}

function onlyWhole(going: string): RunnerRpcError {
  return refusal(
    `a ${going} is under way, and git commits one only as a whole: commit everything, or finish it in the terminal`,
  );
}

/** A commit of these paths, or of everything, as the two trees it is between. */
async function changeOf(dir: string, user: RunAs, paths?: readonly string[]): Promise<string> {
  return `${await treeOfHead(dir, user)}:${await treeToCommit(dir, user, paths)}`;
}

/**
 * What a commit would bring, before anybody makes it (ADR-0227): the text it adds, in parts, and a
 * name for exactly this change, which `git.commit` takes back.
 */
export async function gitChange(
  options: GitOptions,
  params: RunnerRequestParams<"git.change">,
): Promise<{ change: string; diff: string; next: number | null }> {
  const dir = dirOf(options, params);
  const user = params.user_id;
  const paths = params.paths?.length ? params.paths : undefined;
  if (paths) {
    const going = await underWay(dir, user);
    if (going) throw onlyWhole(going);
  }
  const change = params.change ?? (await changeOf(dir, user, paths));
  const [from = "", to = ""] = change.split(":");
  const { size, diff, next } = await whatIsAdded(dir, user, from, to, {
    ...(paths ? { paths: (await namedFiles(dir, user, paths)).only } : {}),
    max: CHANGE_LIMIT,
    at: params.from ?? 0,
    part: CHANGE_PART,
  });
  if (size > CHANGE_LIMIT) {
    throw refusal(
      `there is more than ${CHANGE_LIMIT / 1024 / 1024} MB of text in this change, too much to look through for credentials; have .gitignore name what was installed or built, or commit fewer files at a time`,
    );
  }
  return { change, diff, next };
}

/** How long a commit waits for another git to be done with the index. */
const LOCK_MS = 3_000;

/**
 * One git at a time writes the index, and one that meets another gives up at once. The other is an
 * agent's `git status` as often as not, or somebody's in a terminal, and is done in a moment. `work` is
 * done again from its beginning, so whatever it makes sure of still holds when it gets through.
 */
async function whenIndexIsFree<T>(work: () => Promise<T>): Promise<T> {
  for (const until = Date.now() + LOCK_MS; ; await Bun.sleep(100)) {
    try {
      return await work();
    } catch (error) {
      if (Date.now() > until || !/index\.lock\b/.test(String(error))) throw error;
    }
  }
}

export async function gitCommit(options: GitOptions, params: RunnerRequestParams<"git.commit">) {
  const dir = dirOf(options, params);
  enforce(options.policy, {
    kind: "git.commit",
    project: params.project,
    paths: params.paths ?? [],
  });
  const git = gitAt(dir, params.user_id, identity(params.author ?? undefined));
  const paths = params.paths?.length ? params.paths : undefined;
  const result = await whenIndexIsFree(async () => {
    if (params.change && (await changeOf(dir, params.user_id, paths)) !== params.change) {
      throw changedSince();
    }
    return paths
      ? commitOnly(git, params.message, await namedFiles(dir, params.user_id, paths))
      : commitAll(git, params.message);
  });
  if (!result.commit) throw new Error("nothing to commit");
  return committed(result);
}

/** Only what was read is committed: something written since has been read by nobody. */
function changedSince(): RunnerRpcError {
  return new RunnerRpcError(
    JSON_RPC_ERRORS.conflict,
    "the files have changed since they were read, so nothing was committed",
  );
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
  { add, only }: { add: string[]; only: string[] },
): Promise<CommitResult> {
  if (add.length > 0) await git.add(["--", ...add.map(literal)]);
  try {
    return await git.commit(message, ["--only", "--", ...only.map(literal)]);
  } catch (error) {
    const going = /partial commit during a ([\w-]+)/.exec(String(error))?.[1];
    if (!going) throw error;
    throw onlyWhole(going);
  }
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
    const listed = (await listWorktrees(git)).find((one) => samePath(one.path, path));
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

/** Whether two paths are one directory, however each is spelled. */
function samePath(a: string, b: string): boolean {
  return relative(realish(a), realish(b)) === "";
}

/** What git calls changed in a checkout: edited, staged, or new and not ignored. */
async function uncommitted(dir: string, user: RunAs): Promise<string[]> {
  const raw = await plain(dir, user, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
  ]);
  const parts = raw.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? "";
    files.push(entry.slice(3));
    // A rename or a copy is followed by the name it had.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return files;
}

/** The branch a checkout is on, or null: a rebase in the middle, or somebody's detached HEAD. */
async function branchIn(dir: string, user: RunAs): Promise<string | null> {
  const name = (await plain(dir, user, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  return name === "HEAD" ? null : name;
}

/**
 * The repositories inside a checkout that are the only copy of something: a commit here says which
 * commit of one is checked out and holds nothing of what is in it, so that goes with the directory.
 */
async function reposOfTheirOwn(dir: string, user: RunAs, tree: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await plain(dir, user, ["ls-tree", "-r", "-z", tree])).split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    // A submodule nobody has asked for is an empty directory.
    if (!existsSync(join(dir, path, ".git"))) continue;
    if (await isOnlyCopy(join(dir, path), user)) out.push(path);
  }
  return out;
}

/**
 * Whether a repository has something its remote has not. One an agent has made has no remote; a
 * submodule, or a clone of something, is what was fetched until somebody works in it.
 */
async function isOnlyCopy(repo: string, user: RunAs): Promise<boolean> {
  if ((await uncommitted(repo, user)).length > 0) return true;
  if (!(await plain(repo, user, ["remote"])).trim()) return true;
  // A submodule's commit may have been fetched by itself, and be on no branch of the remote's.
  const fetched = await plain(repo, user, ["rev-parse", "-q", "--verify", "FETCH_HEAD"]).catch(
    () => "",
  );
  const theirs = ["--remotes", "--tags", ...(fetched.trim() ? [fetched.trim()] : [])];
  const own = ["rev-list", "--count", "HEAD", "--branches", "--not", ...theirs];
  return (await plain(repo, user, own)).trim() !== "0";
}

const REPOS_OF_THEIR_OWN = "a git repository inside the worktree has work that is only there";

/** What git has not settled yet goes nowhere: `git add` would take the marks in the files for text. */
async function assertNoConflicts(dir: string, user: RunAs): Promise<void> {
  const unmerged = await plain(dir, user, ["diff", "--name-only", "--diff-filter=U"]);
  if (unmerged.trim()) {
    throw refusal(`there are merge conflicts in ${some(unmerged.trim().split("\n"))}`);
  }
}

/** Where what is checked out left the first of these branches that this repository has. */
async function leftAt(dir: string, user: RunAs, branches: readonly string[]): Promise<string> {
  for (const branch of branches) {
    const at = await plain(dir, user, ["merge-base", "--end-of-options", branch, "HEAD"]).catch(
      () => "",
    );
    if (at.trim()) return at.trim();
  }
  throw refusal(`it has no history in common with ${branches.join(" or ")}`);
}

/** How many changed files a status names: enough to say what it is about. */
const STATUS_FILES = 100;

/**
 * How much of a change is read before it is committed. An answer is one message on the socket the
 * runner has to the api, which closes on one of 16 MB with everybody's terminals on it; and all of it
 * is looked through for credentials. More than this is not what somebody wrote but what they
 * installed or built.
 */
const DIFF_LIMIT = 4 * 1024 * 1024;

/**
 * Where a branch is checked out, and what is there that no commit has (ADR-0202): in the directory
 * `worktree.create` gives it, whatever is on it by now, else wherever git says the branch is.
 */
export async function worktreeStatus(
  options: GitOptions,
  params: RunnerRequestParams<"worktree.status">,
): Promise<WorktreeStatusResult> {
  assertBranchName(params.branch);
  const dir = dirOf(options, params);
  const at = worktreeAt(options.root, params.workspace_id, params.project, params.branch);
  const listed = await listWorktrees(gitAt(dir, params.user_id));
  const own = at !== null && listed.some((one) => samePath(one.path, at));
  const path = own
    ? at
    : (listed.find((one) => one.branch === params.branch && existsSync(one.path))?.path ?? null);
  if (!path) return { path: null, own: false, branch: null, files: [], changed: 0 };
  const files = await uncommitted(path, params.user_id);
  const out = {
    path,
    own,
    branch: await branchIn(path, params.user_id),
    files: files.slice(0, STATUS_FILES),
    changed: files.length,
  };
  // What is in the project's own directory is not `worktree.commit`'s to commit.
  if (!params.diff || !own || (files.length === 0 && !params.since)) return out;
  const { user_id: user } = params;
  await assertNoConflicts(path, user);
  const tree = await treeToCommit(path, user);
  const repos = await reposOfTheirOwn(path, user, tree);
  if (repos.length > 0) throw refusal(`${REPOS_OF_THEIR_OWN}: ${some(repos)}`);
  const from = params.since ? await leftAt(path, user, params.since) : await treeOfHead(path, user);
  const { size, diff } = await whatIsAdded(path, user, from, tree, { max: DIFF_LIMIT });
  if (size > DIFF_LIMIT) {
    throw refusal(
      `there is more than ${DIFF_LIMIT / 1024 / 1024} MB of it, too much to look through for credentials${files.length > 0 ? ` (${some(files)})` : ""}; have .gitignore name what was installed or built`,
    );
  }
  return { ...out, tree, diff };
}

/**
 * Commits everything in a branch's own worktree, on the branch that is checked out there. Only the
 * tree the caller has read: something written since has been read by nobody, and is not committed.
 */
export async function worktreeCommit(
  options: GitOptions,
  params: RunnerRequestParams<"worktree.commit">,
): Promise<{ commit: string; branch: string }> {
  assertBranchName(params.branch);
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "git.commit", project: params.project, paths: [] });
  const user = params.user_id;
  const path = worktreeAt(options.root, params.workspace_id, params.project, params.branch);
  const listed = await listWorktrees(gitAt(dir, user));
  if (!path || !listed.some((one) => samePath(one.path, path))) {
    throw new Error(`${params.branch} has no worktree here`);
  }
  const branch = await branchIn(path, user);
  if (!branch) throw new Error("the worktree is on no branch, so there is nowhere to commit to");
  const git = gitAt(path, user, identity(params.author));
  await whenIndexIsFree(async () => {
    await git.raw(["add", "-A", "--", "."]);
    const tree = (await git.raw(["write-tree"])).trim();
    if (tree !== params.tree) throw changedSince();
    await git.raw(["commit", "--quiet", "-m", params.message]);
  });
  return { commit: (await git.revparse(["HEAD"])).trim(), branch };
}

/**
 * Refuses to go on when removing this worktree would remove the only copy of something: what is not
 * committed, a repository somebody made in it, and commits that no branch, tag or remote has
 * (ADR-0202). What .gitignore hides does
 * not count, as it does not to git.
 */
async function assertNothingToLose(dir: string, path: string, user: RunAs): Promise<void> {
  const listed = await listWorktrees(gitAt(dir, user));
  if (!listed.some((one) => samePath(one.path, path))) {
    throw refusal(`${path} is not a worktree of this project, so git cannot say what is in it`);
  }
  const files = await uncommitted(path, user);
  if (files.length > 0) {
    throw refusal(`the worktree has work that is not committed: ${some(files)}`);
  }
  const repos = await reposOfTheirOwn(path, user, "HEAD");
  if (repos.length > 0) throw refusal(`${REPOS_OF_THEIR_OWN}: ${some(repos)}`);
  if (await branchIn(path, user)) return;
  const adrift = await plain(path, user, [
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    "--branches",
    "--tags",
    "--remotes",
  ]);
  if (Number(adrift.trim()) > 0) throw refusal("the worktree has commits that are on no branch");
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
  if (!params.discard) await assertNothingToLose(dir, path, params.user_id);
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

/** What a rebase came to: the commit the branch would be at, or why there is none. */
type Replayed = { head: string } | { conflict: boolean; reason: string };

/**
 * A branch replayed onto another, in a worktree made for that and removed again. Never where
 * somebody works: git rebases a checkout, and the project's own directory is the one people have
 * open, while a branch's own worktree has whatever its checks left there.
 */
async function replay(
  params: RunnerRequestParams<"git.merge">,
  input: { dir: string; tip: string; into: string },
): Promise<Replayed> {
  const git = gitAt(input.dir, params.user_id, identity());
  const beside = worktreesDir(input.dir);
  prepareWorktreesDir(beside);
  const remove = async (path: string) => {
    try {
      await git.raw(["worktree", "remove", "--force", path]);
    } catch {
      asUserFs(params.user_id, () => rmSync(path, { recursive: true, force: true }));
      await git.raw(["worktree", "prune"]);
    }
  };
  // A dot in front, which no branch name has, so no branch's own directory is ever in the way.
  const landing = ".landing-";
  for (const one of await listWorktrees(git)) {
    // Left by a runner that stopped half-way: a project lands one branch at a time.
    if (basename(one.path).startsWith(landing)) await remove(one.path).catch(() => undefined);
  }
  const path = join(beside, `${landing}${randomBytes(4).toString("hex")}`);
  try {
    await git.raw(["worktree", "add", "--detach", path, input.tip]);
    const there = gitAt(path, params.user_id, identity());
    try {
      await there.raw(["rebase", input.into]);
    } catch (error) {
      // Two sides that disagree leave files with both of them in. Anything else git refused is
      // not for whoever wrote the branch to resolve.
      const disputed = await plain(path, params.user_id, [
        "diff",
        "--name-only",
        "--diff-filter=U",
      ]).catch(() => "");
      await there.raw(["rebase", "--abort"]).catch(() => undefined);
      return {
        conflict: disputed.trim() !== "",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return { head: (await there.revparse(["HEAD"])).trim() };
  } finally {
    await remove(path).catch(() => undefined);
  }
}

/**
 * Land a branch on another one (spec §5.7 "merge queue with rebase, conflict detection"; task
 * 3.15, ADR-0131, ADR-0202).
 *
 * Rebase then fast-forward, both here, because a queue landing two branches has to do this as one
 * operation or the second one is racing the first. The rebase has a directory of its own, and the
 * base moves without anybody's checkout being switched: the project's directory follows only when it
 * is on the base, by git's own fast-forward, which leaves what is not committed there as it is and
 * refuses when that is in the way.
 *
 * A conflict is not an error: it is the answer, and the queue turns it into something the agent is
 * asked to fix. Nor is a branch with nothing to land, which is not said to have landed.
 */
export async function gitMerge(
  options: GitOptions,
  params: RunnerRequestParams<"git.merge">,
): Promise<GitMergeResult> {
  // Both names reach git as bare arguments: `--exec=…` there is a command run past the policy, so
  // they are names here or nothing (ADR-0164).
  assertBranchName(params.branch);
  if (params.into !== undefined) assertBranchName(params.into);
  const dir = dirOf(options, params);
  const git = gitAt(dir, params.user_id, identity());
  enforce(options.policy, { kind: "git.branch", project: params.project, branch: params.branch });
  const refused = (reason: string, conflict = false) => ({ merged: false, conflict, reason });
  const into = params.into ?? (await git.revparse(["--abbrev-ref", "HEAD"])).trim();
  if (!into || into === "HEAD") return refused("no branch to land on (detached HEAD)");
  assertBranchName(into);
  if (params.branch === into) return refused("a branch cannot land on itself");

  const tip = (await git.revparse(["--verify", `refs/heads/${params.branch}^{commit}`])).trim();
  const base = (await git.revparse(["--verify", `refs/heads/${into}^{commit}`])).trim();
  const own = (await git.raw(["rev-list", "--count", `${base}..${tip}`])).trim();
  const nothing = `nothing to land: every commit on \`${params.branch}\` is on \`${into}\` already`;
  if (own === "0") return refused(nothing);

  let head = tip;
  const shared = await git.raw(["merge-base", base, tip]).catch(() => "");
  if (shared.trim() !== base) {
    if (params.rebase === false) return refused(`\`${params.branch}\` is behind \`${into}\``);
    const replayed = await replay(params, { dir, tip, into });
    if ("reason" in replayed) return refused(replayed.reason, replayed.conflict);
    head = replayed.head;
    if (head === base) return refused(nothing);
  }

  const worktrees = await listWorktrees(git);
  const holding = (branch: string) =>
    worktrees.find((one) => one.branch === branch && existsSync(one.path))?.path ?? null;
  const move = (branch: string, to: string, from: string) =>
    git.raw(["update-ref", "-m", `land ${params.branch}`, `refs/heads/${branch}`, to, from]);
  const baseAt = holding(into);
  try {
    if (baseAt) await gitAt(baseAt, params.user_id, identity()).raw(["merge", "--ff-only", head]);
    else await move(into, head, base);
  } catch (error) {
    const said = error instanceof Error ? error.message.trim() : String(error);
    if (!baseAt) return refused(said);
    const where = samePath(baseAt, dir) ? "the project directory" : baseAt;
    return refused(
      `\`${into}\` is checked out in ${where}, and what is not committed there is in the way: ${said}`,
    );
  }

  // The branch is what landed, so that a second look at it finds nothing left to land. Not in the
  // project's directory: whoever has it checked out there goes on where they are.
  if (head !== tip) {
    const branchAt = holding(params.branch);
    try {
      if (!branchAt) await move(params.branch, head, tip);
      else if (!samePath(branchAt, dir)) {
        await gitAt(branchAt, params.user_id, identity()).raw(["reset", "--keep", head]);
      }
    } catch {
      // It has landed either way; the branch stays as it was written.
    }
  }
  return { merged: true, head };
}
