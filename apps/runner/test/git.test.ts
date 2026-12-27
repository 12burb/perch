import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSON_RPC_ERRORS, splitPatches } from "@perch/events";
import {
  gitBranch,
  gitChange,
  gitCommit,
  gitDiff,
  gitMerge,
  gitPush,
  gitStatus,
  worktreeCommit,
  worktreeCreate,
  worktreeRemove,
  worktreeStatus,
} from "../src/git.ts";
import { PolicyDenied, runnerPolicy } from "../src/policy.ts";
import { projectDir, setupProject } from "../src/projects.ts";

/**
 * Task 1.5: git.status/diff/commit/push/branch and worktree.create/remove on a project, with the
 * policy hook on the writes; the push lands on a local bare remote.
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000dd";
const ctx = { workspace_id: WS, user_id: USER, cap: "test", project: PROJECT } as const;
const author = { name: "Perch Tests", email: "tests@perch.test" };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function project(): Promise<{ root: string; dir: string }> {
  const root = mkdtempSync(join(tmpdir(), "perch-git-"));
  dirs.push(root);
  await setupProject({ root }, { ...ctx, source: { kind: "empty", defaultBranch: "main" } });
  return { root, dir: projectDir(root, WS, PROJECT) };
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** A merge by hand. It says who does it: without a name git stops before it has compared a line. */
function mergeOf(cwd: string, branch: string) {
  const who = ["-c", "user.name=x", "-c", "user.email=x@x"];
  return Bun.spawnSync(["git", ...who, "merge", branch], { cwd });
}

describe("git methods (task 1.5)", () => {
  test("status, commit, diff, and branches on a fresh project", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "b.txt"), "two\n");

    const before = await gitStatus(opts, ctx);
    expect(before).toMatchObject({ branch: "main", clean: false, ahead: 0, behind: 0 });
    expect(before.files.map((f) => `${f.path}:${f.index}${f.workingTree}`).sort()).toEqual([
      "a.txt:??",
      "b.txt:??",
    ]);
    // An unborn branch still answers diff (the index).
    expect(await gitDiff(opts, ctx)).toEqual({ diff: "", files: [], patches: [] });

    const first = await gitCommit(opts, { ...ctx, message: "first", author });
    expect(first.commit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(first.branch).toBe("main");
    expect(first.summary.changes).toBe(2);
    expect(git(dir, "log", "-1", "--format=%an <%ae>")).toBe("Perch Tests <tests@perch.test>");
    expect(await gitStatus(opts, ctx)).toMatchObject({ clean: true, files: [] });
    await expect(gitCommit(opts, { ...ctx, message: "empty", author })).rejects.toThrow(
      /nothing to commit/,
    );

    writeFileSync(join(dir, "a.txt"), "one\nthree\n");
    const diff = await gitDiff(opts, ctx);
    expect(diff.diff).toContain("+three");
    expect(diff.files).toEqual([{ path: "a.txt", additions: 1, deletions: 0, binary: false }]);
    // Only the named paths go into the commit.
    writeFileSync(join(dir, "c.txt"), "c\n");
    const second = await gitCommit(opts, { ...ctx, message: "second", paths: ["a.txt"], author });
    expect(second.summary.changes).toBe(1);
    expect((await gitStatus(opts, ctx)).files.map((f) => f.path)).toEqual(["c.txt"]);
    expect((await gitDiff(opts, { ...ctx, ref: first.commit })).diff).toContain("+three");

    const listed = await gitBranch(opts, ctx);
    expect(listed).toEqual({ current: "main", branches: ["main"] });
    const created = await gitBranch(opts, { ...ctx, name: "feature", create: true });
    expect(created).toEqual({ current: "feature", branches: ["feature", "main"], created: true });
    expect(await gitBranch(opts, { ...ctx, name: "main" })).toEqual({
      current: "main",
      branches: ["feature", "main"],
    });
    await expect(gitBranch(opts, { ...ctx, name: "nope" })).rejects.toThrow();
  }, 30_000);

  test("looking at a project takes no lock that somebody's commit could meet", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "notes.md"), "one\n");
    await gitCommit(opts, { ...ctx, message: "notes", paths: ["notes.md"], author });
    // The same words at another time: git would like to write down that they are the same.
    const index = join(dir, ".git", "index");
    const written = () => [statSync(index).ino, statSync(index).mtimeMs];
    const before = written();
    utimesSync(join(dir, "notes.md"), new Date(), new Date(Date.now() - 60_000));
    expect(await gitStatus(opts, ctx)).toMatchObject({ clean: true });
    expect(written()).toEqual(before);
  });

  test("a commit waits for another git that is at the index, and not for ever", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    const lock = join(dir, ".git", "index.lock");
    const held = async (paths: string[] | undefined, ms: number) => {
      writeFileSync(lock, "");
      const freed = Bun.sleep(ms).then(() => rmSync(lock, { force: true }));
      try {
        return await gitCommit(opts, { ...ctx, message: "notes", author, ...(paths && { paths }) });
      } finally {
        await freed;
      }
    };
    writeFileSync(join(dir, "a.md"), "one\n");
    expect((await held(["a.md"], 400)).summary.changes).toBe(1);
    writeFileSync(join(dir, "b.md"), "two\n");
    expect((await held(undefined, 400)).summary.changes).toBe(1);
    // One that a git left behind as it died is for a person to look at.
    writeFileSync(join(dir, "c.md"), "three\n");
    await expect(held(["c.md"], 4_000)).rejects.toThrow("index.lock");
    expect(git(dir, "log", "--oneline").split("\n")).toHaveLength(2);
  }, 20_000);

  test("a commit of named files holds those files, whatever else is staged", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    const inHead = () => git(dir, "show", "--name-status", "--format=", "HEAD").split("\n").sort();
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "b.txt"), "two\n");
    // Before there is a first commit, too.
    git(dir, "add", "b.txt");
    await gitCommit(opts, { ...ctx, message: "first", author, paths: ["a.txt"] });
    expect(inHead()).toEqual(["A\ta.txt"]);
    expect(git(dir, "status", "--porcelain")).toBe("A  b.txt");

    writeFileSync(join(dir, "a.txt"), "one\nmore\n");
    writeFileSync(join(dir, "c.txt"), "new\n");
    const second = await gitCommit(opts, {
      ...ctx,
      message: "second",
      author,
      paths: ["a.txt", "c.txt"],
    });
    expect(second.summary.changes).toBe(2);
    expect(inHead()).toEqual(["A\tc.txt", "M\ta.txt"]);
    expect(git(dir, "status", "--porcelain")).toBe("A  b.txt");

    // One that is gone is a change like another, and a staged rename is one row with two names.
    unlinkSync(join(dir, "c.txt"));
    git(dir, "mv", "a.txt", "renamed.txt");
    await gitCommit(opts, { ...ctx, message: "third", author, paths: ["c.txt", "renamed.txt"] });
    expect(inHead()).toEqual(["D\tc.txt", "R100\ta.txt\trenamed.txt"]);
    expect(git(dir, "status", "--porcelain")).toBe("A  b.txt");

    // So is one whose removal is staged already, which git has no name for to stage again.
    git(dir, "rm", "-q", "renamed.txt");
    await gitCommit(opts, { ...ctx, message: "gone", author, paths: ["renamed.txt"] });
    expect(inHead()).toEqual(["D\trenamed.txt"]);
    expect(git(dir, "status", "--porcelain")).toBe("A  b.txt");

    // A name is a name and not a pattern.
    writeFileSync(join(dir, "d.txt"), "d\n");
    await expect(
      gitCommit(opts, { ...ctx, message: "all of them", author, paths: ["*.txt"] }),
    ).rejects.toThrow();
    expect(git(dir, "log", "-1", "--format=%s")).toBe("gone");
  }, 30_000);

  test("during a merge git commits only the whole, and the answer says so", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    await gitBranch(opts, { ...ctx, name: "other", create: true });
    writeFileSync(join(dir, "a.txt"), "theirs\n");
    await gitCommit(opts, { ...ctx, message: "theirs", author });
    await gitBranch(opts, { ...ctx, name: "main" });
    writeFileSync(join(dir, "a.txt"), "ours\n");
    await gitCommit(opts, { ...ctx, message: "ours", author });
    expect(mergeOf(dir, "other").exitCode).not.toBe(0);
    writeFileSync(join(dir, "a.txt"), "both\n");
    await expect(
      gitCommit(opts, { ...ctx, message: "settled", author, paths: ["a.txt"] }),
    ).rejects.toThrow(/merge is under way.*commit everything/);
    const whole = await gitCommit(opts, { ...ctx, message: "settled", author });
    expect(whole.commit).not.toBe("");
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("4");
  }, 30_000);

  test("worktrees live beside the project and go away cleanly", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    const created = await worktreeCreate(opts, { ...ctx, branch: "perch/task-1" });
    expect(created.branch).toBe("perch/task-1");
    expect(created.path).toBe(join(`${dir}.worktrees`, "perch-task-1"));
    expect(existsSync(join(created.path, "a.txt"))).toBe(true);
    expect(git(created.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("perch/task-1");
    expect((await gitBranch(opts, ctx)).branches).toContain("perch/task-1");
    expect(await worktreeRemove(opts, { ...ctx, branch: "perch/task-1" })).toEqual({
      removed: true,
    });
    expect(existsSync(created.path)).toBe(false);
    expect(await worktreeRemove(opts, { ...ctx, branch: "perch/task-1" })).toEqual({
      removed: false,
    });
    // An existing branch gets a worktree without -b.
    const again = await worktreeCreate(opts, { ...ctx, branch: "perch/task-1" });
    expect(existsSync(again.path)).toBe(true);
  }, 30_000);

  test("push sets the upstream on origin; protected branches are refused before any push", async () => {
    const { root, dir } = await project();
    const remote = join(mkdtempSync(join(tmpdir(), "perch-remote-")), "origin.git");
    dirs.push(join(remote, ".."));
    git(root, "init", "--bare", remote);
    git(dir, "remote", "add", "origin", remote);
    writeFileSync(join(dir, "a.txt"), "one\n");
    const opts = { root, policy: runnerPolicy() };
    await gitCommit(opts, { ...ctx, message: "first", author });

    const pushed = await gitPush(opts, ctx);
    expect(pushed).toMatchObject({ pushed: true, remote: "origin", branch: "main" });
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(dir, "rev-parse", "HEAD"));
    expect(await gitStatus(opts, ctx)).toMatchObject({ tracking: "origin/main", ahead: 0 });

    const guarded = { root, policy: runnerPolicy({ protectedBranches: ["main"] }) };
    await expect(gitPush(guarded, ctx)).rejects.toThrow(PolicyDenied);
    await gitBranch(opts, { ...ctx, name: "feature", create: true });
    writeFileSync(join(dir, "b.txt"), "two\n");
    await gitCommit(opts, { ...ctx, message: "second", author });
    expect(await gitPush(guarded, { ...ctx, branch: "feature" })).toMatchObject({
      branch: "feature",
    });
    expect(git(remote, "rev-parse", "refs/heads/feature")).toBe(git(dir, "rev-parse", "HEAD"));
  }, 30_000);
});

describe("a change larger than one answer (ADR-0216)", () => {
  test("is shown without the files that do not fit, and says so to whoever asked for that", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy(), shown: { diff: 2_000, files: 3 } };
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "data.csv"), "0\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    writeFileSync(join(dir, "a.txt"), "two\n");
    writeFileSync(join(dir, "data.csv"), "1,2,3\n".repeat(1_000));
    for (const name of ["b.txt", "c.txt"]) writeFileSync(join(dir, name), "new\n");

    for (const ref of [{}, { ref: "HEAD" }]) {
      const cut = await gitDiff(opts, { ...ctx, ...ref, cut: true });
      expect(cut.truncated).toBe(true);
      expect(cut.diff).toContain("+two");
      expect(cut.diff).not.toContain("1,2,3");
      expect(cut.patches.map((one) => one.path)).not.toContain("data.csv");
      expect(cut.files).toContainEqual({
        path: "data.csv",
        additions: 1_000,
        deletions: 1,
        binary: false,
      });
      // All of it, or an error: a part of a change is not what is read before a commit.
      const whole = await gitDiff(opts, { ...ctx, ...ref });
      expect(whole.diff).toContain("1,2,3");
      expect(whole).not.toHaveProperty("truncated");
    }
    // What counts is what is sent: a character may be three bytes there, or be written as six.
    writeFileSync(join(dir, "data.csv"), "鳥".repeat(1_000));
    writeFileSync(join(dir, "a.txt"), "\u001b".repeat(1_000));
    const wide = await gitDiff(opts, { ...ctx, ref: "HEAD", cut: true });
    expect(wide.patches.map((one) => one.path)).toEqual(["b.txt", "c.txt"]);
    const status = await gitStatus(opts, { ...ctx, cut: true });
    expect(status.files).toHaveLength(3);
    expect(status).toMatchObject({ clean: false, truncated: true });
    const all = await gitStatus(opts, ctx);
    expect(all.files).toHaveLength(4);
    expect(all).not.toHaveProperty("truncated");
  }, 30_000);
});

describe("what a commit would bring (ADR-0227)", () => {
  const added = (diff: string) =>
    diff
      .split("\n")
      .filter((line) => /^\+(?!\+\+ (?:b\/|\/dev\/null))/.test(line))
      .map((line) => line.slice(1));

  /** Reads a change to its end, and holds the commit to it. */
  async function readAndCommit(root: string, paths?: string[]) {
    const opts = { root, policy: runnerPolicy() };
    const asked = { ...ctx, ...(paths ? { paths } : {}) };
    let { change, diff, next } = await gitChange(opts, asked);
    while (next !== null) {
      const more = await gitChange(opts, { ...asked, change, from: next });
      diff += more.diff;
      next = more.next;
    }
    return {
      diff,
      commit: () => gitCommit(opts, { ...asked, change, message: "read", author }),
    };
  }

  test("is all of it, however the files are named, staged or marked", async () => {
    const { root, dir } = await project();
    // Before there is a first commit, staged already.
    writeFileSync(join(dir, "first.txt"), "staged first\n");
    git(dir, "add", "first.txt");
    for (const paths of [undefined, ["first.txt"], ["."]]) {
      expect(added((await readAndCommit(root, paths)).diff), String(paths)).toEqual([
        "staged first",
      ]);
    }
    await (await readAndCommit(root)).commit();

    writeFileSync(join(dir, ".gitignore"), "*.env\n");
    writeFileSync(join(dir, ".gitattributes"), "*.lock -diff\n*.odd diff=odd\n*.crlf eol=crlf\n");
    git(dir, "config", "diff.odd.binary", "true");
    await (await readAndCommit(root)).commit();

    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "café.ts"), "named\n++ as a header is\n");
    writeFileSync(join(dir, "deps.lock"), "marked\n");
    writeFileSync(join(dir, "a.odd"), "driven\n");
    writeFileSync(join(dir, "a.crlf"), "line ending\r\n");
    writeFileSync(join(dir, "local.env"), "ignored and staged\n");
    git(dir, "add", "-f", "local.env");
    writeFileSync(join(dir, "other.env"), "ignored\n");
    writeFileSync(join(dir, "logo.png"), Buffer.from([0x89, 0x50, 0, 1, 2, 3]));
    const whole = ["named", "++ as a header is", "marked", "driven", "line ending"];
    const all = await readAndCommit(root);
    expect(added(all.diff).sort()).toEqual([...whole, "ignored and staged"].sort());
    expect(all.diff).toContain("+++ b/src/café.ts");
    expect(all.diff).toContain("logo.png differ");
    for (const paths of [["src"], ["src/café.ts"], ["./src/"]]) {
      expect(added((await readAndCommit(root, paths)).diff)).toEqual(whole.slice(0, 2));
    }
    expect(added((await readAndCommit(root, ["local.env"])).diff)).toEqual(["ignored and staged"]);
    await all.commit();
    expect(git(dir, "status", "--porcelain")).toBe("");

    // A removal that is staged, of a file that is still there: naming it commits what is there.
    writeFileSync(join(dir, "local.env"), "still there\n");
    git(dir, "rm", "-q", "--cached", "local.env");
    for (const paths of [["local.env"], ["."]]) {
      expect(added((await readAndCommit(root, paths)).diff)).toEqual(["still there"]);
    }
    expect(added((await readAndCommit(root)).diff)).toEqual([]);
    // Nothing of this is left where a commit of nobody's would find it.
    expect(git(dir, "status", "--porcelain")).toBe("D  local.env");
  }, 60_000);

  test("is what is committed, or nothing is", async () => {
    const { root, dir } = await project();
    writeFileSync(join(dir, "a.txt"), "read\n");
    writeFileSync(join(dir, "b.txt"), "read\n");
    for (const paths of [undefined, ["a.txt"]]) {
      const { commit } = await readAndCommit(root, paths);
      writeFileSync(join(dir, "a.txt"), `not read ${paths}\n`);
      await expect(commit()).rejects.toMatchObject({ code: JSON_RPC_ERRORS.conflict });
    }
    // Somebody else's file is somebody else's.
    const { commit } = await readAndCommit(root, ["a.txt"]);
    writeFileSync(join(dir, "b.txt"), "not read\n");
    expect((await commit()).summary.changes).toBe(1);
  }, 60_000);

  test("comes in parts, and is refused when it is more than anybody wrote", async () => {
    const { root, dir } = await project();
    // Lines, and one that is longer than a part and has no letter where a part could end.
    const line = `x${"é".repeat(1_500_000)}`;
    writeFileSync(join(dir, "long.txt"), `${"a line of it\n".repeat(400_000)}${line}\nthe end\n`);
    const { diff } = await readAndCommit(root);
    expect(added(diff)).toHaveLength(400_002);
    expect(added(diff).at(-2) === line).toBe(true);
    expect(added(diff).at(-1)).toBe("the end");
    writeFileSync(join(dir, "longer.txt"), "a line of what was built\n".repeat(1_500_000));
    await expect(readAndCommit(root)).rejects.toThrow(/more than 32 MB.*fewer files/);
    expect(added((await readAndCommit(root, ["long.txt"])).diff)).toHaveLength(400_002);
  }, 60_000);
});

describe("what a session left in its worktree (ADR-0203)", () => {
  /** A project with a commit, a file of somebody's own beside it, and a branch in a worktree. */
  async function working() {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    writeFileSync(join(dir, "mine.txt"), "half done\n");
    const branch = "dawn/fix";
    const { path } = await worktreeCreate(opts, { ...ctx, branch, base: "main" });
    return { dir, opts, branch, path };
  }

  /** What the branch would bring to main, read and then committed: what the api does. */
  async function shipped(opts: Parameters<typeof worktreeStatus>[0], branch: string) {
    const at = { ...ctx, branch };
    const read = await worktreeStatus(opts, { ...at, diff: true, since: ["origin/x", "main"] });
    if (read.changed === 0) return { read, commit: null };
    const tree = read.tree ?? "";
    const { commit } = await worktreeCommit(opts, { ...at, tree, message: "a fix", author });
    return { read, commit };
  }

  test("is committed on its branch, and the project's own directory is left alone", async () => {
    const { dir, opts, branch, path } = await working();
    expect(await shipped(opts, branch)).toMatchObject({ read: { diff: "" }, commit: null });
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "new.txt"), "new\n");
    expect((await gitStatus(opts, { ...ctx, worktree: branch })).files).toHaveLength(2);

    const { commit: made } = await shipped(opts, branch);
    expect(made).toBe(git(path, "rev-parse", "HEAD"));
    expect(git(dir, "show", "--name-only", "--format=%an", branch)).toBe(
      `${author.name}\n\na.txt\nnew.txt`,
    );
    // Nothing is left to commit, and what the branch brings is still read whole.
    const { read, commit } = await shipped(opts, branch);
    expect(commit).toBeNull();
    expect(splitPatches(read.diff ?? "").map((one) => one.path)).toEqual(["a.txt", "new.txt"]);
    expect(await gitStatus(opts, { ...ctx, worktree: branch })).toMatchObject({
      branch,
      clean: true,
    });
    expect(git(dir, "status", "--porcelain")).toBe("?? mine.txt");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(dir, "rev-list", "--count", "main")).toBe("1");
  }, 30_000);

  test("is said to be elsewhere when it is, and is not read with a conflict in it", async () => {
    const { opts, branch, path } = await working();
    expect(await worktreeStatus(opts, { ...ctx, branch: "dawn/none", diff: true })).toMatchObject({
      path: null,
      own: false,
    });

    // The agent moved its directory to a branch of its own choosing.
    git(path, "checkout", "-q", "-b", "elsewhere");
    writeFileSync(join(path, "a.txt"), "theirs\n");
    expect((await worktreeStatus(opts, { ...ctx, branch, diff: true })).branch).toBe("elsewhere");
    git(path, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qam", "theirs");
    git(path, "checkout", "-q", branch);
    writeFileSync(join(path, "a.txt"), "ours\n");
    expect((await shipped(opts, branch)).commit).not.toBeNull();
    expect(mergeOf(path, "elsewhere").exitCode).not.toBe(0);
    await expect(shipped(opts, branch)).rejects.toThrow(/conflicts in a\.txt/);
  }, 30_000);

  test("is read as it would be committed, and is that or is not committed (ADR-0227)", async () => {
    const { opts, branch, path } = await working();
    writeFileSync(join(path, ".gitignore"), "*.env\n");
    writeFileSync(join(path, ".gitattributes"), "*.lock -diff\n");
    writeFileSync(join(path, "deps.lock"), "marked\n");
    writeFileSync(join(path, "local.env"), "ignored and staged\n");
    git(path, "add", "-f", "local.env");
    const read = () =>
      worktreeStatus(opts, { ...ctx, branch, diff: true, since: ["origin/x", "main"] });
    const { diff, tree } = await read();
    expect(splitPatches(diff ?? "").map((one) => one.path)).toContain("local.env");
    expect(diff).toContain("+marked");
    expect(diff).toContain("+ignored and staged");
    const at = { ...ctx, branch, message: "read", author };
    writeFileSync(join(path, "a.txt"), "not read\n");
    await expect(worktreeCommit(opts, { ...at, tree: tree ?? "" })).rejects.toMatchObject({
      code: JSON_RPC_ERRORS.conflict,
    });
    const made = await worktreeCommit(opts, { ...at, tree: (await read()).tree ?? "" });
    expect(made.commit).toBe(git(path, "rev-parse", "HEAD"));
    // Nor do the marks hide anything from a look at what is not committed alone.
    writeFileSync(join(path, "deps.lock"), "marked again\n");
    expect((await worktreeStatus(opts, { ...ctx, branch, diff: true })).diff).toContain(
      "+marked again",
    );
  }, 30_000);

  test("is not all changed where git writes files with other line endings than it keeps", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    // What Git for Windows is set to when nobody says otherwise.
    git(dir, "config", "core.autocrlf", "true");
    const branch = "dawn/fix";
    const { path } = await worktreeCreate(opts, { ...ctx, branch, base: "main" });
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("one\r\n");
    writeFileSync(join(path, "new.txt"), "new\r\n");
    const { files } = await gitDiff(opts, { ...ctx, ref: "main", worktree: branch });
    expect(files).toEqual([{ path: "new.txt", additions: 1, deletions: 0, binary: false }]);
    const { read } = await shipped(opts, branch);
    expect(splitPatches(read.diff ?? "")).toMatchObject([
      { path: "new.txt", additions: 1, deletions: 0 },
    ]);
  }, 30_000);

  test("is compared with where its branch left the first of the others that is here", async () => {
    const { dir, opts, branch, path } = await working();
    git(dir, "add", "a.txt");
    writeFileSync(join(dir, "later.txt"), "landed since\n");
    await gitCommit(opts, { ...ctx, message: "main went on", author, paths: ["later.txt"] });
    writeFileSync(join(path, "new.txt"), "new\n");
    const tip = await gitDiff(opts, { ...ctx, ref: "main", worktree: branch });
    expect(tip.files.map((one) => one.path)).toEqual(["later.txt", "new.txt"]);
    const { read } = await shipped(opts, branch);
    expect(splitPatches(read.diff ?? "")).toMatchObject([
      { path: "new.txt", additions: 1, deletions: 0 },
    ]);
    expect((await shipped(opts, branch)).read.diff).toBe(read.diff ?? "");

    // What the remote has already is not read again.
    git(dir, "update-ref", "refs/remotes/origin/x", git(path, "rev-parse", "HEAD"));
    expect((await shipped(opts, branch)).read.diff).toBe("");
    await expect(
      worktreeStatus(opts, { ...ctx, branch, diff: true, since: ["none", "nor-this"] }),
    ).rejects.toThrow(/no history in common with none or nor-this/);
  }, 30_000);
});

describe("names and paths are values, never options (ADR-0164)", () => {
  test("a branch name git could read as an option or a refspec is refused before git runs", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    writeFileSync(join(dir, "a.txt"), "edited, not committed\n");
    await expect(gitBranch(opts, { ...ctx, name: "-f" })).rejects.toThrow(/not a branch name/);
    // The working tree is as it was: nothing was reset.
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("edited, not committed\n");
    for (const name of ["+HEAD:refs/heads/main", "--force", "a b", "a..b"]) {
      await expect(gitPush(opts, { ...ctx, branch: name })).rejects.toThrow(/not a branch name/);
      await expect(gitBranch(opts, { ...ctx, name, create: true })).rejects.toThrow(
        /not a branch name/,
      );
    }
    const made = await gitBranch(opts, { ...ctx, name: "feature/ok-1", create: true });
    expect(made.current).toBe("feature/ok-1");
  }, 30_000);

  test("a merge names its branches, so `--exec` never reaches git rebase", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    const marker = join(root, "ran");
    for (const name of [`--exec=touch ${marker}`, "-f", "+HEAD:refs/heads/main"]) {
      await expect(gitMerge(opts, { ...ctx, branch: name, into: "main" })).rejects.toThrow(
        /not a branch name/,
      );
      await expect(gitMerge(opts, { ...ctx, branch: "main", into: name })).rejects.toThrow(
        /not a branch name/,
      );
    }
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  test("a path to stage is a path: what .gitignore hides stays out of the commit", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, ".gitignore"), "local.env\n");
    writeFileSync(join(dir, "local.env"), "KEY=value\n");
    writeFileSync(join(dir, "a.txt"), "one\n");
    await expect(
      gitCommit(opts, { ...ctx, message: "with a flag", author, paths: ["--force", "local.env"] }),
    ).rejects.toThrow();
    expect(git(dir, "ls-files")).not.toContain("local.env");
    await gitCommit(opts, { ...ctx, message: "just a", author, paths: ["a.txt", ".gitignore"] });
    expect(git(dir, "ls-files").split("\n").sort()).toEqual([".gitignore", "a.txt"]);
  }, 30_000);
});

/**
 * Task 3.15's merge, and the thing CI caught that a developer's machine cannot: a rebase writes
 * commits, and a runner is a fresh container with no `user.email` in it. The first branch to land
 * hides this — its rebase is a no-op because the base has not moved — so the bug only appears on
 * the *second* branch, which is exactly what happened on run 35084505896.
 *
 * An empty `user.name` in the repository's own config is how this is made local and hermetic: git
 * refuses to write a commit with an empty ident, and nothing but `GIT_AUTHOR_*` in the environment
 * can override it — which is precisely what the fix supplies and what a bare container lacks.
 */
describe("landing a branch (task 3.15)", () => {
  async function repoWithTwoBranches() {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "base.txt"), "base\n");
    await gitCommit(opts, { ...ctx, message: "first", author });

    for (const [branch, file] of [
      ["perch/one", "one.txt"],
      ["perch/two", "two.txt"],
    ] as const) {
      const made = await worktreeCreate(opts, { ...ctx, branch, base: "main" });
      writeFileSync(join(made.path, file), "hello\n");
      git(made.path, "add", ".");
      git(
        made.path,
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "commit",
        "-m",
        file,
      );
    }
    return { root, dir, opts };
  }

  test("two branches land in turn: the second rebases onto the first", async () => {
    const { dir, opts } = await repoWithTwoBranches();
    // The repository has no identity to commit with, the way a bare container has none.
    git(dir, "config", "user.name", "");
    git(dir, "config", "user.email", "");

    const first = await gitMerge(opts, { ...ctx, branch: "perch/one", into: "main" });
    expect(first).toMatchObject({ merged: true });
    // The one that has to replay a commit, which is where a missing identity bites.
    const second = await gitMerge(opts, { ...ctx, branch: "perch/two", into: "main" });
    expect(second.reason ?? "").not.toContain("empty ident");
    expect(second).toMatchObject({ merged: true });

    const files = git(dir, "ls-tree", "--name-only", "HEAD").split("\n");
    expect(files).toContain("one.txt");
    expect(files).toContain("two.txt");
  }, 30_000);

  test("a branch that cannot be replayed is a conflict, and main is left alone", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "same.txt"), "base\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    for (const [branch, body] of [
      ["perch/left", "left\n"],
      ["perch/right", "right\n"],
    ] as const) {
      const made = await worktreeCreate(opts, { ...ctx, branch, base: "main" });
      writeFileSync(join(made.path, "same.txt"), body);
      git(made.path, "add", ".");
      git(
        made.path,
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "commit",
        "-m",
        branch,
      );
    }
    expect(await gitMerge(opts, { ...ctx, branch: "perch/left", into: "main" })).toMatchObject({
      merged: true,
    });
    const refused = await gitMerge(opts, { ...ctx, branch: "perch/right", into: "main" });
    expect(refused).toMatchObject({ merged: false, conflict: true });
    // Nothing half-applied: the rebase was aborted and main is where it was.
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // Every git call here spawns a process; thirty seconds is what the rest of this file asks for,
    // and Windows CI needs it (the default five ran out at 5219 ms on run 35147885279).
  }, 30_000);

  /** A branch with one committed file on it, in no worktree: what somebody made in the Git panel. */
  function branchWith(dir: string, branch: string, file: string, body: string): void {
    const was = git(dir, "rev-parse", "--abbrev-ref", "HEAD");
    git(dir, "checkout", "-q", "-b", branch, "main");
    writeFileSync(join(dir, file), body);
    git(dir, "add", file);
    git(dir, "-c", "user.name=T", "-c", "user.email=t@perch.test", "commit", "-qm", file);
    git(dir, "checkout", "-q", was);
  }

  test("the project directory stays on the branch somebody is working on, and the base moves", async () => {
    const { dir, opts } = await repoWithTwoBranches();
    git(dir, "checkout", "-q", "-b", "robins", "main");
    writeFileSync(join(dir, "draft.txt"), "half a thought\n");
    // The first is a fast-forward and the second has to be replayed; neither happens here.
    for (const branch of ["perch/one", "perch/two"]) {
      const landed = await gitMerge(opts, { ...ctx, branch, into: "main" });
      expect(landed).toEqual({ merged: true, head: git(dir, "rev-parse", "main") });
    }
    expect(git(dir, "ls-tree", "--name-only", "main").split("\n")).toEqual([
      "base.txt",
      "one.txt",
      "two.txt",
    ]);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("robins");
    expect(existsSync(join(dir, "one.txt"))).toBe(false);
    expect(readFileSync(join(dir, "draft.txt"), "utf8")).toBe("half a thought\n");
    // The branch that was replayed is what landed, in the ref and in its own worktree.
    expect(git(dir, "rev-parse", "perch/two")).toBe(git(dir, "rev-parse", "main"));
    const own = join(`${dir}.worktrees`, "perch-two");
    expect(existsSync(join(own, "one.txt"))).toBe(true);
    expect(git(own, "status", "--porcelain")).toBe("");
  }, 30_000);

  test("an uncommitted edit in the project directory is not the branch's conflict", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "README.md"), "# the site\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    for (const name of ["one", "two", "three"]) branchWith(dir, name, `${name}.txt`, `${name}\n`);
    writeFileSync(join(dir, "README.md"), "# the site, as I would have it\n");
    for (const branch of ["one", "two"]) {
      expect(await gitMerge(opts, { ...ctx, branch, into: "main" })).toMatchObject({
        merged: true,
      });
    }
    // The directory is on the base, so it has what landed, and the edit is as it was.
    expect(readFileSync(join(dir, "two.txt"), "utf8").trimEnd()).toBe("two");
    expect(git(dir, "status", "--porcelain")).toBe("M README.md");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("as I would have it");
    // Where it was replayed is gone again.
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);

    // A file of theirs where the branch brings one: git leaves it alone, and so nothing lands. That
    // is not two sides disagreeing, and the agent that wrote the branch could do nothing about it.
    writeFileSync(join(dir, "three.txt"), "mine\n");
    const before = git(dir, "rev-parse", "main");
    const refused = await gitMerge(opts, { ...ctx, branch: "three", into: "main" });
    expect(refused).toMatchObject({ merged: false, conflict: false });
    expect(refused.reason).toContain("three.txt");
    expect(refused.reason).toContain("project directory");
    expect(git(dir, "rev-parse", "main")).toBe(before);
    expect(readFileSync(join(dir, "three.txt"), "utf8")).toBe("mine\n");
  }, 30_000);

  test("a branch with nothing of its own says so, and does not count as landed", async () => {
    const { dir, opts } = await repoWithTwoBranches();
    git(dir, "branch", "empty", "main");
    const refused = await gitMerge(opts, { ...ctx, branch: "empty", into: "main" });
    expect(refused).toMatchObject({ merged: false, conflict: false });
    expect(refused.reason).toMatch(/nothing to land/);
    // And the second time the same branch comes round.
    expect((await gitMerge(opts, { ...ctx, branch: "perch/one", into: "main" })).merged).toBe(true);
    expect((await gitMerge(opts, { ...ctx, branch: "perch/one", into: "main" })).merged).toBe(
      false,
    );
  }, 30_000);

  test("a branch checked out in the project directory lands without the directory moving", async () => {
    const { dir, opts } = await repoWithTwoBranches();
    branchWith(dir, "mine", "mine.txt", "mine\n");
    expect((await gitMerge(opts, { ...ctx, branch: "perch/one", into: "main" })).merged).toBe(true);
    git(dir, "checkout", "-q", "mine");
    const at = git(dir, "rev-parse", "HEAD");
    expect((await gitMerge(opts, { ...ctx, branch: "mine", into: "main" })).merged).toBe(true);
    expect(git(dir, "ls-tree", "--name-only", "main").split("\n")).toContain("mine.txt");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
    expect(git(dir, "rev-parse", "HEAD")).toBe(at);
    expect(git(dir, "status", "--porcelain")).toBe("");
  }, 30_000);

  test("two branches whose names flatten to one directory never share a checkout", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "a\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    const slash = await worktreeCreate(opts, { ...ctx, branch: "feat/x" });
    // Asking again for the same branch is still asking where it is.
    expect(await worktreeCreate(opts, { ...ctx, branch: "feat/x" })).toEqual(slash);
    await expect(worktreeCreate(opts, { ...ctx, branch: "feat-x" })).rejects.toThrow(
      /already holds the branch feat\/x/,
    );
  }, 30_000);

  test("a directory in a worktree's place is not taken for one git made", async () => {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "a\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    const made = await worktreeCreate(opts, { ...ctx, branch: "perch/one" });
    // Somebody's own directory beside it, a repository even: still not a checkout of this project.
    const own = join(`${dir}.worktrees`, "notes");
    mkdirSync(own);
    git(own, "init", "-q");
    writeFileSync(join(own, "keep.txt"), "mine\n");
    await expect(worktreeCreate(opts, { ...ctx, branch: "notes" })).rejects.toThrow(
      /not a worktree of this project/,
    );
    expect(readFileSync(join(own, "keep.txt"), "utf8")).toBe("mine\n");
    // The one git made is still answered, from wherever the caller spells it.
    expect(await worktreeCreate(opts, { ...ctx, branch: "perch/one" })).toEqual(made);
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "a link in a worktree's place, or in the place of all of them, is refused and left alone",
    async () => {
      const { root, dir } = await project();
      const opts = { root, policy: runnerPolicy() };
      writeFileSync(join(dir, "a.txt"), "a\n");
      await gitCommit(opts, { ...ctx, message: "first", author });
      const elsewhere = mkdtempSync(join(tmpdir(), "perch-elsewhere-"));
      dirs.push(elsewhere);
      mkdirSync(join(elsewhere, "notes"));
      writeFileSync(join(elsewhere, "notes", "keep.txt"), "mine\n");

      symlinkSync(elsewhere, `${dir}.worktrees`);
      const both = [worktreeCreate, worktreeRemove] as const;
      for (const run of both) {
        await expect(run(opts, { ...ctx, branch: "notes" })).rejects.toThrow(/not a directory/);
      }
      unlinkSync(`${dir}.worktrees`);
      mkdirSync(`${dir}.worktrees`);
      symlinkSync(join(elsewhere, "notes"), join(`${dir}.worktrees`, "notes"));
      for (const run of both) {
        await expect(run(opts, { ...ctx, branch: "notes" })).rejects.toThrow(/not a directory/);
      }
      expect(readFileSync(join(elsewhere, "notes", "keep.txt"), "utf8")).toBe("mine\n");
    },
    30_000,
  );
});

/**
 * What an agent wrote and did not commit is in its worktree and nowhere else (ADR-0202): the runner
 * says what is there, commits it when it is asked to, and does not remove the only copy.
 */
describe("what is in a worktree and nowhere else (ADR-0202)", () => {
  const as = ["-c", "user.name=T", "-c", "user.email=t@perch.test"];

  async function worked() {
    const { root, dir } = await project();
    const opts = { root, policy: runnerPolicy() };
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, ".gitignore"), "*.log\n");
    await gitCommit(opts, { ...ctx, message: "first", author });
    const branch = "perch/key-1";
    const { path } = await worktreeCreate(opts, { ...ctx, branch, base: "main" });
    return { dir, opts, branch, path, at: { ...ctx, branch } };
  }

  test("a worktree with uncommitted work is not removed, unless it may be discarded", async () => {
    const { opts, path, at } = await worked();
    for (const [file, body] of [
      ["new.txt", "new\n"],
      ["a.txt", "one and more\n"],
    ] as const) {
      writeFileSync(join(path, file), body);
      await expect(worktreeRemove(opts, at)).rejects.toThrow(/not committed/);
      expect(readFileSync(join(path, file), "utf8")).toBe(body);
      git(path, "stash", "-u", "-q");
    }
    // What .gitignore hides is no work of anybody's: that never held a worktree back.
    writeFileSync(join(path, "debug.log"), "noise\n");
    expect(await worktreeRemove(opts, at)).toEqual({ removed: true });

    const again = await worktreeCreate(opts, at);
    writeFileSync(join(again.path, "new.txt"), "new\n");
    expect(await worktreeRemove(opts, { ...at, discard: true })).toEqual({ removed: true });
    expect(existsSync(again.path)).toBe(false);
  }, 30_000);

  test("commits no branch has hold a worktree back too", async () => {
    const { dir, opts, path, at } = await worked();
    git(path, "checkout", "-q", "--detach");
    writeFileSync(join(path, "b.txt"), "b\n");
    git(path, "add", ".");
    git(path, "-c", "user.name=T", "-c", "user.email=t@perch.test", "commit", "-qm", "adrift");
    await expect(worktreeRemove(opts, at)).rejects.toThrow(/no branch/);
    git(dir, "branch", "kept", git(path, "rev-parse", "HEAD"));
    expect(await worktreeRemove(opts, at)).toEqual({ removed: true });
  }, 30_000);

  test("the status says where a branch is checked out, and what is not committed there", async () => {
    const { dir, opts, path, at, branch } = await worked();
    expect(await worktreeStatus(opts, { ...at, diff: true })).toEqual({
      path,
      own: true,
      branch,
      files: [],
      changed: 0,
    });
    writeFileSync(join(path, "naïve.txt"), "words\n");
    git(path, "checkout", "-q", "-b", "elsewhere");
    const now = await worktreeStatus(opts, { ...at, diff: true });
    expect(now).toMatchObject({ own: true, branch: "elsewhere", files: ["naïve.txt"], changed: 1 });
    expect(now.diff).toContain("+words");
    // Nowhere, and then in the project's own directory.
    git(dir, "branch", "quiet");
    expect(await worktreeStatus(opts, { ...ctx, branch: "quiet" })).toMatchObject({
      path: null,
      own: false,
      changed: 0,
    });
    // That one is other people's too, so there is nothing to commit for anybody in it.
    writeFileSync(join(dir, "a.txt"), "mine\n");
    const { path: where, ...there } = await worktreeStatus(opts, {
      ...ctx,
      branch: "main",
      diff: true,
    });
    // The same directory, however git spells it: on Windows a path has more than one name.
    expect(realpathSync.native(where ?? "")).toBe(realpathSync.native(dir));
    expect(there).toEqual({
      own: false,
      branch: "main",
      files: ["a.txt"],
      changed: 1,
    });
  }, 30_000);

  test("what is committed is what was read", async () => {
    const { dir, opts, path, at, branch } = await worked();
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "b.txt"), "b\n");
    writeFileSync(join(path, "debug.log"), "noise\n");
    // Staged by force: git would commit it, so it is in what is read.
    writeFileSync(join(path, "kept.log"), "wanted\n");
    git(path, "add", "-f", "kept.log");
    const read = await worktreeStatus(opts, { ...at, diff: true });
    expect(read.diff).toContain("+two");
    expect(read.diff).toContain("+wanted");
    expect(read.diff).not.toContain("noise");
    const tree = read.tree ?? "";

    // Something is written after that: it has not been read, so nothing is committed.
    writeFileSync(join(path, "late.txt"), "late\n");
    const input = { ...at, tree, message: "KEY-1 a change", author };
    await expect(worktreeCommit(opts, input)).rejects.toThrow(/changed since/);
    unlinkSync(join(path, "late.txt"));
    const made = await worktreeCommit(opts, input);
    expect(made).toEqual({ commit: git(dir, "rev-parse", branch), branch });
    expect(git(dir, "log", "-1", "--format=%an %s", branch)).toBe("Perch Tests KEY-1 a change");
    expect(git(dir, "rev-parse", `${branch}^{tree}`)).toBe(tree);
    expect(git(dir, "ls-tree", "--name-only", branch).split("\n")).toEqual([
      ".gitignore",
      "a.txt",
      "b.txt",
      "kept.log",
    ]);
    // The project's own directory had no part in it.
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "log", "-1", "--format=%s", "main")).toBe("first");
  }, 30_000);

  test("a worktree on no branch, or in the middle of a merge, is left to somebody", async () => {
    const { opts, path, at } = await worked();
    writeFileSync(join(path, "b.txt"), "b\n");
    git(path, "checkout", "-q", "--detach");
    const read = await worktreeStatus(opts, { ...at, diff: true });
    const input = { ...at, tree: read.tree ?? "", message: "KEY-1", author };
    await expect(worktreeCommit(opts, input)).rejects.toThrow(/on no branch/);
    git(path, "checkout", "-q", at.branch);

    git(path, "add", ".");
    git(path, ...as, "commit", "-qm", "b");
    git(path, "checkout", "-q", "-b", "other", "main");
    writeFileSync(join(path, "b.txt"), "another b\n");
    git(path, "add", ".");
    git(path, ...as, "commit", "-qm", "other b");
    expect(Bun.spawnSync(["git", ...as, "merge", at.branch], { cwd: path }).exitCode).not.toBe(0);
    await expect(worktreeStatus(opts, { ...at, diff: true })).rejects.toThrow(/conflict/);
    await expect(worktreeRemove(opts, at)).rejects.toThrow(/not committed/);
  }, 30_000);

  test("a repository an agent made inside its worktree is not taken for committed", async () => {
    const { opts, path, at } = await worked();
    const app = join(path, "app");
    git(path, "init", "-q", "-b", "main", "app");
    writeFileSync(join(app, "app.txt"), "a new app\n");
    const read = () => worktreeStatus(opts, { ...at, diff: true });
    // Git will not add one with no commit, and of one with a commit it adds only which commit it is.
    await expect(read()).rejects.toThrow(/git add failed: .*app\//);
    git(app, "add", ".");
    git(app, ...as, "commit", "-qm", "the app");
    await expect(read()).rejects.toThrow(/only there: app$/);
    // The agent may have committed that much itself, and then git calls the worktree clean.
    git(path, "add", ".");
    git(path, ...as, "commit", "-qm", "add the app");
    expect((await read()).changed).toBe(0);
    await expect(worktreeRemove(opts, at)).rejects.toThrow(/only there: app$/);
    expect(readFileSync(join(app, "app.txt"), "utf8")).toBe("a new app\n");
  }, 30_000);

  test("a submodule is what its remote has, until somebody works in it", async () => {
    const { dir, opts, path, at } = await worked();
    // Pinned to a commit that is on none of the remote's branches any more, as they come to be.
    const lib = join(dir, "..", "lib");
    git(dir, "init", "-q", "-b", "main", lib);
    git(lib, ...as, "commit", "-q", "--allow-empty", "-m", "one");
    git(lib, "checkout", "-q", "-b", "gone");
    git(lib, ...as, "commit", "-q", "--allow-empty", "-m", "pinned");
    const pinned = git(lib, "rev-parse", "HEAD");
    git(lib, "checkout", "-q", "main");
    git(lib, "config", "uploadpack.allowAnySHA1InWant", "true");
    const from = ["-c", "protocol.file.allow=always"];
    git(path, ...from, "submodule", "--quiet", "add", `file://${lib}`, "lib");
    const sub = join(path, "lib");
    git(lib, "branch", "-qD", "gone");
    git(sub, "update-ref", "-d", "refs/remotes/origin/gone");
    git(sub, ...from, "fetch", "-q", "origin", pinned);
    git(sub, "checkout", "-q", pinned);

    const read = await worktreeStatus(opts, { ...at, diff: true });
    expect(read.diff).toContain(`+Subproject commit ${pinned}`);
    await worktreeCommit(opts, { ...at, tree: read.tree ?? "", message: "use lib", author });
    // A commit in it that nobody else has is another matter, and so is one it was moved on to.
    git(sub, ...as, "commit", "-q", "--allow-empty", "-m", "a fix");
    await expect(worktreeStatus(opts, { ...at, diff: true })).rejects.toThrow(/only there: lib$/);
    git(sub, "checkout", "-q", pinned);
    expect(await worktreeRemove(opts, at)).toEqual({ removed: true });
  }, 30_000);

  test("a change too large to be read is refused, and not sent", async () => {
    const { opts, path, at } = await worked();
    writeFileSync(join(path, "bundle.js"), "a line of what was built\n".repeat(200_000));
    await expect(worktreeStatus(opts, { ...at, diff: true })).rejects.toThrow(
      /more than 4 MB of it.*bundle\.js/,
    );
    // Whether something is uncommitted is another question, which has a short answer.
    expect((await worktreeStatus(opts, at)).files).toEqual(["bundle.js"]);
  }, 30_000);
});
