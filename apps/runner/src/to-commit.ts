/**
 * What a commit would hold, read before it is made (spec §5.7 "secret scanning on every agent diff
 * before commit"; ADR-0202, ADR-0203, ADR-0227).
 *
 * Two questions, and git answers both: which tree the commit would have, and what that tree has that
 * the one before it had not. The first is asked of a copy of the repository's own index, so what was
 * staged earlier, past `.gitignore` too, is in it. The second is asked from a repository that has no
 * files, so that nothing the project says about its files (`-diff`, a driver of its own) is there to
 * leave one of them out.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import { JSON_RPC_ERRORS, RunnerRpcError } from "@perch/events";
import { asUserFs, type RunAs, userTempDir } from "./identity.ts";
import { cloneEnv, runGit } from "./projects.ts";

/** What git prints, as it prints it: file names unquoted, and nothing trimmed or added. */
export function plain(
  dir: string,
  user: RunAs,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  return runGit(["-c", "core.quotePath=false", ...args], {
    cwd: dir,
    env: cloneEnv(process.env, env),
    timeoutMs: 120_000,
    user,
    raw: true,
  });
}

/** An answer, and not a failure: the runner has looked, and this is why it will not. */
export function refusal(why: string): RunnerRpcError {
  return new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, why);
}

/** The first few of a list of names, for a message somebody reads. */
export function some(files: string[]): string {
  const shown = files.slice(0, 5).join(", ");
  return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown;
}

/** A path as a pathspec that is that path: never an option, and never a pattern (ADR-0164). */
export const literal = (path: string) => `:(literal)${path}`;

type Row = { index: string; path: string; from?: string };

/** What git calls changed in a checkout, a staged rename as one row with both its names. */
async function changes(dir: string, user: RunAs): Promise<Row[]> {
  const raw = await plain(dir, user, ["status", "--porcelain=v1", "-z"]);
  const parts = raw.split("\0").filter(Boolean);
  const rows: Row[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? "";
    const row: Row = { index: entry.charAt(0), path: entry.slice(3) };
    if (/[RC]/.test(entry.slice(0, 2))) row.from = parts[++i];
    rows.push(row);
  }
  return rows;
}

/** Whether a commit of these paths takes a file: named itself, or in a folder that is. */
function takes(paths: readonly string[]): (file: string) => boolean {
  const named = paths.map((path) => posix.normalize(path).replace(/\/$/, ""));
  return (file) => named.some((one) => one === "." || one === file || file.startsWith(`${one}/`));
}

/**
 * How git is told to commit these files and no others: what to stage first, what to name to
 * `git commit --only`, and what that takes from the directory although its removal is staged.
 */
export async function namedFiles(
  dir: string,
  user: RunAs,
  paths: readonly string[],
): Promise<{ add: string[]; only: string[]; back: string[] }> {
  const rows = await changes(dir, user);
  // `git status` tells a staged rename as one row under the new name; the old one goes with it.
  const from = rows.filter((row) => row.index === "R" && row.from && paths.includes(row.path));
  // A file whose removal is staged is in neither place `git add` looks; the commit finds it in HEAD.
  const removed = rows.filter((row) => row.index === "D").map((row) => row.path);
  const taken = takes(paths);
  return {
    add: paths.filter((path) => !removed.includes(path)),
    only: [...paths, ...from.map((row) => row.from ?? "")],
    back: removed.filter(
      (path) => taken(path) && lstatSync(join(dir, path), { throwIfNoEntry: false }),
    ),
  };
}

/**
 * The tree a commit would have: of everything in a checkout, or of the files it is named. A copy of
 * the checkout's own index with the same `git add` run on it, and not a snapshot from nothing: what
 * was staged past `.gitignore`, or is tracked in spite of it, is committed too, so it is read too.
 */
export async function treeToCommit(
  dir: string,
  user: RunAs,
  paths?: readonly string[],
): Promise<string> {
  const index = resolve(dir, (await plain(dir, user, ["rev-parse", "--git-path", "index"])).trim());
  const scratch = userTempDir(user, "perch-index-");
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  const add = (...args: string[]) => plain(dir, user, ["add", ...args], env);
  try {
    // A repository nobody has staged anything in has no index yet.
    if (existsSync(index)) asUserFs(user, () => copyFileSync(index, env.GIT_INDEX_FILE));
    try {
      if (paths) {
        const named = await namedFiles(dir, user, paths);
        if (named.add.length > 0) await add("--", ...named.add.map(literal));
        if (named.back.length > 0) await add("-f", "--", ...named.back.map(literal));
      } else await add("-A", "--", ".");
    } catch (error) {
      throw refusal(error instanceof Error ? error.message : String(error));
    }
    return (await plain(dir, user, ["write-tree"], env)).trim();
  } finally {
    asUserFs(user, () => rmSync(scratch, { recursive: true, force: true }));
  }
}

/** The tree a commit starts from: what is checked out, or nothing before there is a first one. */
export async function treeOfHead(dir: string, user: RunAs): Promise<string> {
  const head = ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"];
  const tree = (await plain(dir, user, head).catch(() => "")).trim();
  if (tree) return tree;
  const scratch = userTempDir(user, "perch-index-");
  try {
    // An index that is not there is an empty one.
    const env = { GIT_INDEX_FILE: join(scratch, "none") };
    return (await plain(dir, user, ["write-tree"], env)).trim();
  } finally {
    asUserFs(user, () => rmSync(scratch, { recursive: true, force: true }));
  }
}

/**
 * What one tree has that another had not, as a diff to be read by a program: no lines around the
 * changes, and no file left out for what `.gitattributes` or the repository's own config says of it.
 * Only one that is binary in itself, by git's own look at its bytes, is named and not shown.
 *
 * git writes it to a file: `size` is known before any of it is in memory, nothing that is larger than
 * `max` ever is, and a `part` of so many bytes is read by itself, up to the end of a line.
 */
export async function whatIsAdded(
  dir: string,
  user: RunAs,
  from: string,
  to: string,
  options: { paths?: readonly string[]; max?: number; at?: number; part?: number } = {},
): Promise<{ size: number; diff: string; next: number | null }> {
  const ask = async (...args: string[]) => (await plain(dir, user, args)).trim();
  const objects = resolve(dir, await ask("rev-parse", "--git-path", "objects"));
  const format = await ask("rev-parse", "--show-object-format");
  const scratch = userTempDir(user, "perch-bare-");
  const env = {
    GIT_DIR: join(scratch, "git"),
    GIT_DEFAULT_HASH: format,
    GIT_ATTR_NOSYSTEM: "1",
  };
  const settings = ["-c", `core.attributesFile=${join(scratch, "none")}`];
  try {
    await plain(scratch, user, ["init", "--quiet", "--bare", "--template="], env);
    const file = join(scratch, "diff");
    await plain(
      scratch,
      user,
      [
        ...settings,
        "diff",
        `--output=${file}`,
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--unified=0",
        "-M",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        from,
        to,
        "--",
        ...(options.paths ?? []).map(literal),
      ],
      { ...env, GIT_OBJECT_DIRECTORY: objects },
    );
    return asUserFs(user, () => readPart(file, options));
  } finally {
    asUserFs(user, () => rmSync(scratch, { recursive: true, force: true }));
  }
}

function readPart(
  file: string,
  { max = Number.POSITIVE_INFINITY, at = 0, part }: { max?: number; at?: number; part?: number },
): { size: number; diff: string; next: number | null } {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > max) return { size, diff: "", next: null };
    // One byte more than is asked for, to see whether a letter goes on in it.
    const bytes = Buffer.alloc(Math.max(0, Math.min(size - at, (part ?? size) + 1)));
    let read = 0;
    while (read < bytes.length) {
      const more = readSync(fd, bytes, read, bytes.length - read, at + read);
      if (more === 0) break;
      read += more;
    }
    let end = Math.min(read, part ?? size);
    if (at + end < size) {
      // At the end of a line; in one longer than a part, not in the middle of a letter at least.
      const line = bytes.lastIndexOf(10, end - 1) + 1;
      if (line > 0) end = line;
      else while (end > 1 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    }
    const next = at + end;
    return { size, diff: bytes.toString("utf8", 0, end), next: next < size ? next : null };
  } finally {
    closeSync(fd);
  }
}
