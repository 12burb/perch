/**
 * Checkpoints (task 1.13; spec §7.6 session.checkpoint / session.restore, §6 session_checkpoints):
 * a snapshot of the project's working tree — tracked and untracked files, ignores honored, never
 * `.git` — as a commit under `refs/perch/checkpoints/<session>/<turn>`. The same snapshot gives a
 * diff of the working tree against any ref (new files included), a restore back to a checkpoint,
 * and `git apply` of a patch forward or in reverse. Every path a restore or an apply touches goes
 * through the policy's fs.write rules first.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type FileDiff,
  JSON_RPC_ERRORS,
  type RunnerRequestParams,
  RunnerRpcError,
  splitPatches,
} from "@perch/events";
import { assertNoConflicts, type GitOptions, worktreeAt } from "./git.ts";
import { asUserFs, type RunAs, userTempDir } from "./identity.ts";
import { enforce } from "./policy.ts";
import { cloneEnv, projectDir, runGit } from "./projects.ts";
import { treeToCommit, whatIsAdded } from "./to-commit.ts";

const REF_BASE = "refs/perch/checkpoints";
const PERCH_IDENTITY = {
  GIT_AUTHOR_NAME: "Perch",
  GIT_AUTHOR_EMAIL: "noreply@perch.local",
  GIT_COMMITTER_NAME: "Perch",
  GIT_COMMITTER_EMAIL: "noreply@perch.local",
};

/** Where a session's checkpoint for a turn lives in the project's repository. */
export function checkpointRef(sessionId: string, turn: number): string {
  return `${REF_BASE}/${sessionId}/${turn}`;
}

/**
 * The directory a snapshot is of: the project's, or the worktree of the branch it names. It must
 * be a repository. A session in a worktree never works in the project's own checkout, so a restore
 * that fell back to it would put somebody else's files back to an earlier moment.
 */
export function repoDir(
  root: string,
  params: { workspace_id: string; project: string; worktree?: string | undefined },
): string {
  if (params.worktree) {
    const path = worktreeAt(root, params.workspace_id, params.project, params.worktree);
    if (!path || !existsSync(join(path, ".git"))) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `worktree ${params.worktree} does not exist`,
      );
    }
    return path;
  }
  const dir = projectDir(root, params.workspace_id, params.project);
  if (!existsSync(join(dir, ".git"))) {
    throw new RunnerRpcError(
      JSON_RPC_ERRORS.invalidParams,
      "project is not a git repository on this runner",
    );
  }
  return dir;
}

/**
 * The settings every snapshot command runs under. Line-ending conversion is off: a checkpoint is
 * the bytes that were in the working tree and a restore puts those bytes back. Git for Windows
 * turns `core.autocrlf` on by default, which would rewrite every LF file as CRLF on the way back
 * out — a whole-file change nobody asked for. A project's own `.gitattributes` still applies, as
 * it would to any other git command.
 */
const PLUMBING = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.eol=lf",
  "-c",
  "core.safecrlf=false",
];

/** The same with the line endings git itself would store, for a comparison with what it did store. */
const AS_COMMITTED = ["-c", "core.quotePath=false", "-c", "core.safecrlf=false"];

/** A scratch directory of `user`'s, removed with their credentials, never root's (ADR-0171). */
function removeScratch(user: RunAs, dir: string): void {
  asUserFs(user, () => rmSync(dir, { recursive: true, force: true }));
}

/** Plumbing, as the member who asked (ADR-0171). */
function git(
  dir: string,
  user: RunAs,
  args: string[],
  env: Record<string, string> = {},
  settings: readonly string[] = PLUMBING,
): Promise<string> {
  return runGit([...settings, ...args], {
    cwd: dir,
    env: cloneEnv(process.env, env),
    timeoutMs: 120_000,
    user,
    raw: true,
  });
}

/**
 * The working tree as a tree object: everything `git add -A` would stage, into a scratch index the
 * member's git can write.
 */
export async function snapshotTree(
  dir: string,
  user: RunAs = null,
  settings: readonly string[] = PLUMBING,
): Promise<string> {
  const scratch = userTempDir(user, "perch-index-");
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    await git(dir, user, ["add", "-A", "--", "."], env, settings);
    return (await git(dir, user, ["write-tree"], env, settings)).trim();
  } finally {
    removeScratch(user, scratch);
  }
}

/** `session.checkpoint`: the tree before a turn, as a parentless commit on the checkpoint ref. */
export async function checkpoint(
  options: GitOptions,
  params: RunnerRequestParams<"session.checkpoint">,
): Promise<{ git_ref: string }> {
  const dir = repoDir(options.root, params);
  const user = params.user_id;
  const tree = await snapshotTree(dir, user);
  const message = `perch checkpoint ${params.session_id} turn ${params.turn}`;
  const commit = (
    await git(dir, user, ["commit-tree", tree, "-m", message], PERCH_IDENTITY)
  ).trim();
  await git(dir, user, ["update-ref", checkpointRef(params.session_id, params.turn), commit]);
  return { git_ref: commit };
}

/**
 * How a snapshot to compare with `from` is taken. A checkpoint is bytes, and is compared with bytes.
 * A branch is what git stored, which on Windows is not what it wrote into the directory: byte for
 * byte, every line of every file would be a change.
 */
async function comparable(dir: string, user: RunAs, from: string): Promise<readonly string[]> {
  const commit = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${from}^{commit}`];
  const at = (await git(dir, user, commit).catch(() => "")).trim();
  if (!at) return PLUMBING;
  const found = ["for-each-ref", "--count=1", "--points-at", at, REF_BASE];
  return (await git(dir, user, found)).trim() ? PLUMBING : AS_COMMITTED;
}

/**
 * The checkpoint's commit: the one the api names (a fork's checkpoints were taken under the
 * session it copied, so its ref carries the other session's name), else this session's own ref.
 */
async function resolveCheckpoint(
  dir: string,
  user: RunAs,
  sessionId: string,
  turn: number,
  gitRef?: string,
): Promise<string> {
  for (const candidate of [...(gitRef ? [gitRef] : []), checkpointRef(sessionId, turn)]) {
    try {
      const sha = await git(dir, user, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${candidate}^{commit}`,
      ]);
      if (sha.trim()) return sha.trim();
    } catch {
      // not here: try the next candidate
    }
  }
  throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, `no checkpoint for turn ${turn}`);
}

/** `git diff --name-status -z` between two tree-ish objects, as [status, path] pairs. */
async function changedPaths(
  dir: string,
  user: RunAs,
  from: string,
  to: string,
): Promise<[string, string][]> {
  const raw = await git(dir, user, ["diff", "--name-status", "--no-renames", "-z", from, to]);
  const parts = raw.split("\0").filter((part) => part.length > 0);
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    out.push([(parts[i] ?? "").charAt(0), parts[i + 1] ?? ""]);
  }
  return out;
}

/**
 * `session.restore`: the working tree goes back to the checkpoint. Files that differ are written
 * from the checkpoint's tree; files that did not exist then are removed. Nothing else (ignored
 * files, the index, HEAD, branches) is touched.
 */
export async function restore(
  options: GitOptions,
  params: RunnerRequestParams<"session.restore">,
): Promise<{ git_ref: string; files: string[] }> {
  const dir = repoDir(options.root, params);
  const user = params.user_id;
  const commit = await resolveCheckpoint(dir, user, params.session_id, params.turn, params.git_ref);
  const now = await snapshotTree(dir, user);
  const changes = await changedPaths(dir, user, commit, now);
  if (changes.length === 0) return { git_ref: commit, files: [] };
  for (const [, path] of changes) {
    enforce(options.policy, { kind: "fs.write", project: params.project, path });
  }
  const removed = changes.filter(([status]) => status === "A").map(([, path]) => path);
  const recreated = changes.filter(([status]) => status === "D").map(([, path]) => path);
  const rewritten = changes
    .filter(([status]) => status !== "A" && status !== "D")
    .map(([, path]) => path);
  // Removed first, and as the member: a file standing where the checkpoint had a directory has to
  // go before the directory comes back, and a path under a directory someone swapped for a link is
  // theirs to fail on.
  asUserFs(user, () => {
    for (const path of removed) rmSync(join(dir, path), { force: true });
  });
  const scratch = userTempDir(user, "perch-index-");
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    await git(dir, user, ["read-tree", commit], env);
    const toWrite = [...recreated, ...rewritten];
    for (let i = 0; i < toWrite.length; i += 200) {
      await git(dir, user, ["checkout-index", "-f", "--", ...toWrite.slice(i, i + 200)], env);
    }
  } finally {
    removeScratch(user, scratch);
  }
  for (const [paths, kind] of [
    [rewritten, "change"],
    [recreated, "create"],
    [removed, "delete"],
  ] as const) {
    // `fs.changed` speaks of the project's own directory; a worktree's files are not those.
    if (paths.length > 0 && !params.worktree) {
      options.notify?.({ method: "fs.changed", params: { project: params.project, paths, kind } });
    }
  }
  return { git_ref: commit, files: changes.map(([, path]) => path) };
}

/**
 * A diff from a ref to another ref, or to the working tree as it is now (untracked files included,
 * ignores honored): the unified text, a per-file summary, and one FileDiff per file.
 */
export async function diffRange(
  options: Pick<GitOptions, "root">,
  params: {
    workspace_id: string;
    user_id: string;
    project: string;
    from: string;
    to?: string;
    worktree?: string | undefined;
    /** From where the two parted rather than from the tip of `from`. */
    mergeBase?: boolean;
    maxBytes?: number;
    /** For a program to look through before it is committed: what a commit would hold, all of it. */
    read?: boolean;
  },
): Promise<{
  /** With `read`, and when there is anything to commit from: the tree that was read. */
  tree?: string;
  diff: string;
  files: { path: string; additions: number; deletions: number; binary: boolean }[];
  patches: FileDiff[];
}> {
  // A worktree goes back when its work is over (task 3.14) and its branch stays: what is left to
  // compare with then is the branch, read from the project's repository.
  const gone =
    params.worktree !== undefined &&
    !worktreeAt(options.root, params.workspace_id, params.project, params.worktree);
  const dir = repoDir(options.root, gone ? { ...params, worktree: undefined } : params);
  const branch = params.to ?? (gone ? `refs/heads/${params.worktree}` : undefined);
  if (params.read && !branch) await assertNoConflicts(dir, params.user_id);
  const to =
    branch ??
    (params.read
      ? await treeToCommit(dir, params.user_id)
      : await snapshotTree(
          dir,
          params.user_id,
          await comparable(dir, params.user_id, params.from),
        ));
  const parted = ["merge-base", "--end-of-options", params.from, branch ?? "HEAD"];
  const from = params.mergeBase ? (await git(dir, params.user_id, parted)).trim() : params.from;
  // What follows are revisions: a caller's `--output=…` is a bad revision, not a file written.
  const treeOf = async (ref: string) =>
    (await git(dir, params.user_id, ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`]))
      .trim()
      .split("\n")
      .at(-1) ?? "";
  const added = params.read
    ? await whatIsAdded(dir, params.user_id, await treeOf(from), await treeOf(to), {
        ...(params.maxBytes === undefined ? {} : { max: params.maxBytes }),
      })
    : null;
  const diff =
    added?.diff ??
    (await git(dir, params.user_id, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--end-of-options",
      from,
      to,
    ]));
  const size = added?.size ?? Buffer.byteLength(diff);
  if (params.maxBytes !== undefined && size > params.maxBytes) {
    const mb = (bytes: number) => `${Math.ceil(bytes / 100_000) / 10} MB`;
    throw new RunnerRpcError(
      JSON_RPC_ERRORS.invalidParams,
      `the change is ${mb(size)} of text, more than the ${mb(params.maxBytes)} that is read at once`,
    );
  }
  const patches = splitPatches(diff);
  return {
    ...(params.read && !branch ? { tree: to } : {}),
    diff,
    files: patches.map((patch) => ({
      path: patch.path,
      additions: patch.additions,
      deletions: patch.deletions,
      binary: /\nBinary files .* differ\n?$/.test(patch.patch),
    })),
    patches,
  };
}

/** `git.apply`: a unified patch applied to the working tree (`--reverse` undoes it). */
export async function gitApply(
  options: GitOptions,
  params: RunnerRequestParams<"git.apply">,
): Promise<{ files: string[] }> {
  const dir = repoDir(options.root, params);
  const files = splitPatches(params.patch);
  const paths = [...new Set(files.flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]))];
  if (paths.length === 0) {
    throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, "the patch names no files");
  }
  for (const path of paths) {
    enforce(options.policy, { kind: "fs.write", project: params.project, path });
  }
  const scratch = userTempDir(params.user_id, "perch-patch-", {
    "changes.patch": { content: params.patch, mode: 0o600 },
  });
  const file = join(scratch, "changes.patch");
  try {
    await git(dir, params.user_id, [
      "apply",
      ...(params.reverse ? ["--reverse"] : []),
      "--whitespace=nowarn",
      file,
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, `the patch does not apply: ${message}`);
  } finally {
    removeScratch(params.user_id, scratch);
  }
  if (!params.worktree) {
    options.notify?.({
      method: "fs.changed",
      params: { project: params.project, paths, kind: "change" },
    });
  }
  return { files: paths };
}
