import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingSession } from "@perch/db";
import { FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { findProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 3.14 (spec §6 `coding_sessions.worktree`, §7.6 `worktree.*`): the acceptance is that two
 * sessions edit the same repository at once and neither sees the other's changes.
 *
 * So this is two work items on one project, each handed to an agent, each agent writing the same
 * filename. The runner is the in-process one of laptop mode and the project is a real git
 * repository on disk, so the worktrees are real worktrees and the isolation is git's, not a mock's.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let cookie = "";
let ws = "";
let project = "";
let projectKey = "";

/** What each agent wrote, by session, so the test can prove they wrote different files. */
const wrote = new Map<string, string>();

/**
 * The agent writes `note.txt` in its own directory. The fake engine has no filesystem of its own,
 * so the turn's text carries the path the runner gave it: what matters here is the directory, and
 * the runner is what decides it.
 */
const fake = new FakeEngine({
  script: (turn, ctx) => {
    wrote.set(ctx.sessionId, turn.text);
    return [{ type: "text", delta: `wrote ${turn.text}` }, { type: "done" }];
  },
});

/** An agent that stops on a permission and stays mid-round until something cancels it. */
const hold = new FakeEngine({
  id: "hold",
  script: () => [
    { type: "permission", id: "hold-1", tool: "fs.write", args: { path: "note.txt" } },
    { type: "done" },
  ],
});

/**
 * An agent that writes and stops, as coding agents do: it commits nothing and says nothing of it.
 * The turn says which file and what is in it.
 */
const writer = new FakeEngine({
  id: "writer",
  script: (turn, ctx) => {
    const [file = "", ...body] = turn.text.split("\n");
    const branch = (ctx.params.worktree ?? "").replace(/\//g, "-");
    writeFileSync(join(`${checkout()}.worktrees`, branch, file), body.join("\n"));
    return [{ type: "done" }];
  },
});

/** An agent whose first word is that it cannot: not signed in, say. */
const broken = new FakeEngine({
  id: "broken",
  script: () => [{ type: "error", message: "sign in first" }],
});

/** An agent that takes its time to start, as a program does: `started` is called to let it. */
let started: () => void = () => {};
const slow = new (class extends FakeEngine {
  override async createSession(params: Parameters<FakeEngine["createSession"]>[0]) {
    await new Promise<void>((resolve) => {
      started = resolve;
    });
    return super.createSession(params);
  }
})({ id: "slow", script: () => [{ type: "done" }] });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Perch",
      GIT_AUTHOR_EMAIL: "perch@perch.test",
      GIT_COMMITTER_NAME: "Perch",
      GIT_COMMITTER_EMAIL: "perch@perch.test",
    },
  });
}

beforeAll(async () => {
  booted = await bootTestApp(
    {},
    { engines: [fake, hold, writer, broken, slow], sessions: { silenceMs: 60_000 } },
  );
  projectsDir = mkdtempSync(join(tmpdir(), "perch-worktrees-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 120_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

type Item = {
  id: string;
  identifier: string;
  state: string;
  session_id: string | null;
  uncommitted: { branch: string; path: string; reason: string; detail: string } | null;
};

/** Where this project's checkout and its worktrees are on disk. */
function checkout(): string {
  return join(projectsDir, ws, project);
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("it never happened");
}

const items: Item[] = [];

describe("a worktree per task (task 3.14)", () => {
  test("a project that is a real repository, and two things to do in it", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-wt-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Worktrees" } })) as {
        body: { id: string };
      }
    ).body.id;

    // An empty project: the runner makes it a real git repository on `main`, which is all a
    // worktree needs. Cloning is task 1.4's and would only add a network to this test.
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "the-site", source: "empty", default_branch: "main" },
    })) as { status: number; text: string; body: { id: string; key: string } };
    expect(made.status, made.text).toBe(201);
    project = made.body.id;
    projectKey = made.body.key;

    // Wait for the project to be ready (ADR-0069: the runner sets it up after the 201, and a
    // session on it is a 409 until then — a `.git` directory is the runner's first step, not its
    // last), then put a commit in it: a worktree branches from something, and a repository with
    // no commits has nothing to branch from.
    for (const deadline = Date.now() + 60_000; ; await Bun.sleep(50)) {
      const res = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string; status_message: string | null };
      };
      if (res.body.status === "ready") break;
      if (res.body.status === "error" || Date.now() > deadline) {
        throw new Error(`the project is ${res.body.status}: ${res.body.status_message}`);
      }
    }
    expect(existsSync(join(checkout(), ".git"))).toBe(true);
    writeFileSync(join(checkout(), "README.md"), "# the site\n");
    git(checkout(), "add", ".");
    git(checkout(), "commit", "-m", "first");

    for (const title of ["Fix the header", "Fix the footer"]) {
      const item = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
        method: "POST",
        json: { title },
      })) as { status: number; text: string; body: Item };
      expect(item.status, item.text).toBe(201);
      items.push(item.body);
    }
    expect(items).toHaveLength(2);
  }, 120_000);

  test("the acceptance: two sessions edit the same repository and neither sees the other", async () => {
    const started: string[] = [];
    for (const item of items) {
      const start = (await call(`/api/work-items/${item.id}/start-session`, {
        method: "POST",
        // The prompt is the path the agent would write to; what the test reads is where it is.
        json: { engine: "fake", prompt: "note.txt" },
      })) as { status: number; text: string; body: { session_id: string; item: Item } };
      expect(start.status, start.text).toBe(201);
      started.push(start.body.session_id);
    }
    expect(new Set(started).size).toBe(2);
    await until(() => started.every((id) => wrote.has(id)));

    // Each session is in a worktree of its own, named for its item, and both are on disk at once.
    const sessions = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`)) as {
      body: { sessions: { id: string; worktree: string | null; branch: string | null }[] };
    };
    const rows = sessions.body.sessions.filter((one) => started.includes(one.id));
    expect(rows).toHaveLength(2);
    const branches = rows.map((one) => one.worktree ?? "").sort();
    const [firstBranch = "", secondBranch = ""] = branches;
    expect(branches).toEqual([
      `perch/${projectKey.toLowerCase()}-1`,
      `perch/${projectKey.toLowerCase()}-2`,
    ]);
    for (const row of rows) expect(row.branch).toBe(row.worktree);

    // Two directories, two checkouts of the same repository.
    const dirs = branches.map((branch) =>
      join(`${checkout()}.worktrees`, branch.replace(/\//g, "-")),
    );
    const [first = "", second = ""] = dirs;
    for (const dir of dirs) expect(existsSync(dir)).toBe(true);
    expect(dirs[0]).not.toBe(dirs[1]);

    // And neither sees the other's work: a file written in one is not in the other, nor in the
    // project's own checkout. This is git's isolation, not Perch's.
    writeFileSync(join(first, "note.txt"), "the header is fixed\n");
    expect(existsSync(join(second, "note.txt"))).toBe(false);
    expect(existsSync(join(checkout(), "note.txt"))).toBe(false);
    writeFileSync(join(second, "note.txt"), "the footer is fixed\n");
    expect(readFileSync(join(first, "note.txt"), "utf8")).toContain("header");
    expect(readFileSync(join(second, "note.txt"), "utf8")).toContain("footer");

    // Each is on its own branch, so each is already a pull request waiting to happen.
    expect(git(first, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(firstBranch);
    expect(git(second, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(secondBranch);
  }, 180_000);

  test("a worktree session's diff and restore are its worktree's, never the project checkout's", async () => {
    const row = await findProject(booted.db.db, ws, project);
    const userId = row?.createdBy;
    if (!row || !userId) throw new Error("no project");
    const by = { actor: { type: "user" as const, id: userId }, meta: {} };
    // Somebody's own uncommitted work, in the project directory.
    writeFileSync(join(checkout(), "mine.txt"), "first thoughts\n");
    const session = await booted.sessions.create({
      project: row,
      userId,
      engine: "fake",
      worktree: "perch/review",
      by,
    });
    await booted.sessions.sendTurn(session, userId, { text: "note.txt" }, { by });
    await until(() => !booted.sessions.running(session.id));

    // Then the agent writes in its worktree, and the person goes on writing in the checkout.
    const dir = join(`${checkout()}.worktrees`, "perch-review");
    writeFileSync(join(dir, "agent.txt"), "from the agent\n");
    writeFileSync(join(checkout(), "mine.txt"), "second thoughts\n");

    const diff = await booted.sessions.diff(session, userId, null);
    expect(diff.files.map((file) => file.path)).toEqual(["agent.txt"]);

    // A fork inherits those checkpoints, so it works where they were taken.
    const fork = await booted.sessions.fork(session, userId, by);
    expect(fork.worktree).toBe("perch/review");

    const restored = await booted.sessions.restore(session, userId, 1, by);
    expect(restored.files).toEqual(["agent.txt"]);
    expect(existsSync(join(dir, "agent.txt"))).toBe(false);
    expect(readFileSync(join(checkout(), "mine.txt"), "utf8")).toBe("second thoughts\n");

    // Once the worktree has been given back, what is left to show is its branch.
    writeFileSync(join(dir, "kept.txt"), "committed\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "kept");
    expect(await booted.sessions.dropWorktree(session, userId)).toBe(true);
    const after = await booted.sessions.diff(session, userId, null);
    expect(after.files.map((file) => file.path)).toEqual(["kept.txt"]);
    await expect(booted.sessions.restore(session, userId, 1, by)).rejects.toThrow(/worktree/);
    rmSync(join(checkout(), "mine.txt"));
  }, 60_000);

  test("closing an item gives its directory back, and keeps its branch", async () => {
    const item = items[0];
    if (!item) throw new Error("no item");
    const branch = `perch/${projectKey.toLowerCase()}-1`;
    const dir = join(`${checkout()}.worktrees`, branch.replace(/\//g, "-"));
    expect(existsSync(dir)).toBe(true);

    const closed = (await call(`/api/work-items/${item.id}`, {
      method: "PATCH",
      json: { state: "done" },
    })) as { status: number; text: string; body: Item };
    expect(closed.status, closed.text).toBe(200);
    await until(() => !existsSync(dir));

    // The branch survives: a checkout is a place to work, not the work. So does what was only in the
    // checkout, which is on the branch now (ADR-0202).
    expect(git(checkout(), "branch", "--list", branch)).toContain(branch);
    expect(git(checkout(), "show", `${branch}:note.txt`)).toContain("header");
    // And the other one is untouched.
    expect(existsSync(join(`${checkout()}.worktrees`, `perch-${projectKey.toLowerCase()}-2`))).toBe(
      true,
    );
  }, 120_000);

  test("cancelling an item stops its agent before its directory goes (A-sm-24)", async () => {
    const item = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
      method: "POST",
      json: { title: "Fix the sidebar" },
    })) as { status: number; text: string; body: Item };
    expect(item.status, item.text).toBe(201);
    const start = (await call(`/api/work-items/${item.body.id}/start-session`, {
      method: "POST",
      json: { engine: "hold", prompt: "note.txt" },
    })) as { status: number; text: string; body: { session_id: string } };
    expect(start.status, start.text).toBe(201);
    const sessionId = start.body.session_id;
    const session = await booted.sessions.get(sessionId);
    const dir = join(`${checkout()}.worktrees`, (session?.worktree ?? "").replace(/\//g, "-"));
    expect(existsSync(dir)).toBe(true);
    // The agent is mid-round: stopped on a permission nobody has answered.
    for (const deadline = Date.now() + 20_000; ; await Bun.sleep(50)) {
      if ((await booted.sessions.get(sessionId))?.status === "needs_you") break;
      if (Date.now() > deadline) throw new Error("the agent never asked");
    }

    // What the worktree's session was doing at the moment its directory was taken away.
    const dropped: { sessionId: string; status: string | undefined }[] = [];
    const drop = booted.sessions.dropWorktree.bind(booted.sessions);
    booted.sessions.dropWorktree = async (one: CodingSession, userId: string) => {
      dropped.push({ sessionId: one.id, status: (await booted.sessions.get(one.id))?.status });
      return drop(one, userId);
    };
    try {
      const cancelled = (await call(`/api/work-items/${item.body.id}`, {
        method: "PATCH",
        json: { state: "cancelled" },
      })) as { status: number; text: string };
      expect(cancelled.status, cancelled.text).toBe(200);
      // The agent is stopped and its session ends; only then does the directory go.
      for (const deadline = Date.now() + 20_000; ; await Bun.sleep(50)) {
        if ((await booted.sessions.get(sessionId))?.status === "ended") break;
        if (Date.now() > deadline) throw new Error("the agent was never stopped");
      }
      await until(() => !existsSync(dir));
      const mine = dropped.filter((one) => one.sessionId === sessionId);
      expect(mine.length).toBeGreaterThan(0);
      for (const one of mine) expect(["running", "needs_you"]).not.toContain(one.status);
    } finally {
      booted.sessions.dropWorktree = drop;
    }
  }, 120_000);

  /** An item, handed to an agent; `prompt` is what the agent is told. */
  async function handed(title: string, engine: string, prompt: string, on = project) {
    const item = (await call(`/api/workspaces/${ws}/projects/${on}/work-items`, {
      method: "POST",
      json: { title },
    })) as { status: number; text: string; body: Item };
    expect(item.status, item.text).toBe(201);
    const start = await startOn(item.body.id, engine, prompt);
    expect(start.status, start.text).toBe(201);
    const branch = `perch/${item.body.identifier.toLowerCase()}`;
    return {
      id: item.body.id,
      identifier: item.body.identifier,
      sessionId: start.body.session_id,
      branch,
      dir: join(`${checkout()}.worktrees`, branch.replace(/\//g, "-")),
    };
  }

  const startOn = async (id: string, engine: string, prompt: string) =>
    (await call(`/api/work-items/${id}/start-session`, {
      method: "POST",
      json: { engine, prompt },
    })) as { status: number; text: string; body: { session_id: string } };

  const itemNow = async (id: string) =>
    ((await call(`/api/work-items/${id}`)) as { body: Item }).body;

  const moveTo = async (id: string, state: string) => {
    const moved = await call(`/api/work-items/${id}`, { method: "PATCH", json: { state } });
    expect(moved.status, moved.text).toBe(200);
  };

  async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
    for (const deadline = Date.now() + 20_000; ; await Bun.sleep(50)) {
      if (await check()) return;
      if (Date.now() > deadline) throw new Error(`it never happened: ${what}`);
    }
  }

  const reaches = (id: string, state: string) =>
    eventually(async () => (await itemNow(id)).state === state, `${id} in ${state}`);

  test("what an agent wrote and did not commit is on its branch when the item comes to review", async () => {
    const one = await handed("Say hello", "writer", "hello.txt\nhello there");
    await reaches(one.id, "in_review");
    // Committed by the round's end: under the person's name, and saying what it was for.
    expect(git(checkout(), "show", `${one.branch}:hello.txt`)).toBe("hello there");
    expect(git(checkout(), "log", "-1", "--format=%an|%s", one.branch).trim()).toBe(
      `Robin|${one.identifier} Say hello`,
    );
    expect(git(one.dir, "status", "--porcelain")).toBe("");
    expect((await itemNow(one.id)).uncommitted).toBeNull();

    // Then somebody goes on in that directory by hand, and presses Done. Nothing of that goes either.
    writeFileSync(join(one.dir, "hello.txt"), "hello again\n");
    await moveTo(one.id, "done");
    await until(() => !existsSync(one.dir));
    expect(git(checkout(), "show", `${one.branch}:hello.txt`)).toBe("hello again\n");
    expect(existsSync(join(checkout(), "hello.txt"))).toBe(false);
  }, 60_000);

  test("work that may not be committed stays where it is, and the item says so", async () => {
    const violations: string[] = [];
    const stop = booted.bus.subscribe("policy.violation", (event) => {
      violations.push(event.payload.rule);
    });
    let told = 0;
    const stopItems = booted.bus.subscribe("work_item.updated", (event) => {
      if (event.payload.changes?.includes("uncommitted")) told += 1;
    });
    const planted = `AKIA${"IOSFODNN7QQWERTY"}`;
    const one = await handed("Read the bucket", "writer", `bucket.ts\nconst k = "${planted}";\n`);
    await reaches(one.id, "in_review");
    stop();
    expect(violations).toEqual(["secrets.scan"]);
    const said = (await itemNow(one.id)).uncommitted;
    expect(said).toMatchObject({
      branch: one.branch,
      path: `../${project}.worktrees/${one.branch.replace("/", "-")}`,
      reason: "secret",
    });
    expect(said?.detail).toContain("bucket.ts");
    expect(said?.detail).not.toContain(planted);
    expect(git(checkout(), "log", "--format=%s", `main..${one.branch}`)).toBe("");

    // Done does not take the only copy away: the directory is kept, and the item goes on saying it.
    await moveTo(one.id, "done");
    expect(readFileSync(join(one.dir, "bucket.ts"), "utf8")).toContain(planted);
    expect((await itemNow(one.id)).uncommitted?.reason).toBe("secret");
    // It was said once: looking again and finding the same is no news to the board or the bots.
    expect(told).toBe(1);
    stopItems();

    // Put right where it is, and closed again: committed, given back, nothing left to say.
    writeFileSync(join(one.dir, "bucket.ts"), "const k = process.env.KEY;\n");
    await moveTo(one.id, "in_review");
    await moveTo(one.id, "done");
    await until(() => !existsSync(one.dir));
    expect(git(checkout(), "show", `${one.branch}:bucket.ts`)).toContain("process.env.KEY");
    expect((await itemNow(one.id)).uncommitted).toBeNull();
  }, 60_000);

  test("closing an item twice at once takes its directory once, and says nothing untrue of it", async () => {
    const one = await handed("Sweep the floor", "writer", "floor.txt\nclean");
    await reaches(one.id, "in_review");
    const session = await booted.sessions.get(one.sessionId);
    if (!session) throw new Error("no session");
    writeFileSync(join(one.dir, "floor.txt"), "cleaner\n");
    const drop = () => booted.sessions.dropWorktree(session, session.userId);
    expect((await Promise.all([drop(), drop(), drop()])).filter(Boolean)).toHaveLength(1);
    expect(existsSync(one.dir)).toBe(false);
    expect(git(checkout(), "show", `${one.branch}:floor.txt`)).toBe("cleaner\n");
    expect((await itemNow(one.id)).uncommitted).toBeNull();
  }, 60_000);

  test("a directory on its way out is not taken from under whoever has the item now", async () => {
    const one = await handed("Paint the door", "writer", "door.txt\nred");
    await reaches(one.id, "in_review");
    const old = await booted.sessions.get(one.sessionId);
    if (!old) throw new Error("no session");
    // The next start comes while the directory is being looked through, before it is removed.
    const [, again] = await Promise.all([
      booted.sessions.dropWorktree(old, old.userId),
      startOn(one.id, "hold", "note.txt"),
    ]);
    expect(again.status, again.text).toBe(201);
    await reaches(one.id, "needs_you");
    expect(git(one.dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(one.branch);
    expect(readFileSync(join(one.dir, "door.txt"), "utf8")).toBe("red");
    await moveTo(one.id, "cancelled");
    await until(() => !existsSync(one.dir));
  }, 60_000);

  test("commits an agent left on no branch keep the directory, and the item says it is those", async () => {
    const one = await handed("Tidy the shed", "writer", "shed.txt\ntidy");
    await reaches(one.id, "in_review");
    git(one.dir, "checkout", "-q", "--detach");
    writeFileSync(join(one.dir, "shed.txt"), "tidier\n");
    git(one.dir, "commit", "-qam", "adrift");
    await moveTo(one.id, "done");
    expect(readFileSync(join(one.dir, "shed.txt"), "utf8")).toBe("tidier\n");
    expect((await itemNow(one.id)).uncommitted).toMatchObject({
      reason: "refused",
      detail: "the worktree has commits that are on no branch",
    });
  }, 60_000);

  test("a merge an agent left in the middle is said, and left for somebody to finish", async () => {
    const one = await handed("Change the title", "writer", "title.txt\nours");
    await reaches(one.id, "in_review");
    git(one.dir, "checkout", "-q", "-b", "theirs", "main");
    writeFileSync(join(one.dir, "title.txt"), "theirs\n");
    git(one.dir, "add", ".");
    git(one.dir, "commit", "-qm", "theirs");
    git(one.dir, "checkout", "-q", one.branch);
    expect(() => git(one.dir, "merge", "theirs")).toThrow();
    await moveTo(one.id, "done");
    expect((await itemNow(one.id)).uncommitted).toMatchObject({
      reason: "refused",
      detail: "there are merge conflicts in title.txt",
    });
    expect(readFileSync(join(one.dir, "title.txt"), "utf8")).toContain("<<<<<<<");
  }, 60_000);

  test("an item closed under its agent can be handed to one again", async () => {
    const one = await handed("Fix the menu", "hold", "note.txt");
    await reaches(one.id, "needs_you");
    await moveTo(one.id, "cancelled");
    await eventually(
      async () => (await booted.sessions.get(one.sessionId))?.status === "ended",
      "the agent stopped",
    );
    await eventually(async () => (await itemNow(one.id)).session_id === null, "the item let go");
    // The session said it had ended, and nothing more than that: the item is still cancelled.
    expect((await itemNow(one.id)).state).toBe("cancelled");
    await moveTo(one.id, "backlog");
    const again = await startOn(one.id, "writer", "menu.txt\nsoup");
    expect(again.status, again.text).toBe(201);
    await reaches(one.id, "in_review");
  }, 60_000);

  test("an item closed while its agent is being started has none", async () => {
    const item = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
      method: "POST",
      json: { title: "Never mind" },
    })) as { body: Item };
    started = () => {};
    const waits = started;
    const start = startOn(item.body.id, "slow", "go");
    await until(() => started !== waits);
    const sessionId = (await itemNow(item.body.id)).session_id ?? "";
    await moveTo(item.body.id, "cancelled");
    started();
    // Whoever pressed start is told, and the session never has a round.
    expect((await start).status).toBe(409);
    expect((await booted.sessions.get(sessionId))?.status).toBe("ended");
    expect(booted.sessions.running(sessionId)).toBe(false);
    expect(slow.rounds(sessionId)).toBe(0);
    const dir = join(`${checkout()}.worktrees`, `perch-${item.body.identifier.toLowerCase()}`);
    await until(() => !existsSync(dir));
    expect(await itemNow(item.body.id)).toMatchObject({ state: "cancelled", session_id: null });

    // Nor when it is closed earlier than that, while the start has read it and makes its worktree.
    await moveTo(item.body.id, "backlog");
    const read = await booted.work.item(item.body.id);
    if (!read?.createdBy) throw new Error("no item");
    await moveTo(item.body.id, "done");
    const by = { actor: { type: "user" as const, id: read.createdBy }, meta: {} };
    await expect(
      booted.work.startSession(read, { userId: read.createdBy, engine: "writer", by }),
    ).rejects.toThrow("this item has been closed");
    expect(await itemNow(item.body.id)).toMatchObject({ state: "done", session_id: null });
    await until(() => !existsSync(dir));
  }, 60_000);

  test("an item whose agent failed can be handed to another one", async () => {
    const one = await handed("Fix the search", "broken", "note.txt");
    await reaches(one.id, "needs_you");
    expect((await booted.sessions.get(one.sessionId))?.status).toBe("error");
    await eventually(async () => !booted.sessions.running(one.sessionId), "the round is over");
    // It goes on pointing at that session, whose owner may send it another turn.
    expect((await itemNow(one.id)).session_id).toBe(one.sessionId);

    const again = await startOn(one.id, "writer", "search.txt\nfound");
    expect(again.status, again.text).toBe(201);
    // One agent per item: the session that failed is over now, not waiting for a turn beside it.
    expect((await booted.sessions.get(one.sessionId))?.status).toBe("ended");
    await reaches(one.id, "in_review");
    expect(git(checkout(), "show", `${one.branch}:search.txt`)).toBe("found");
  }, 60_000);

  test("cancelling an item stops its agent in the project's own directory too", async () => {
    // Nothing committed yet, so there is nothing for a worktree to branch from.
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "brand-new", source: "empty", default_branch: "main" },
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    await eventually(async () => {
      const res = (await call(`/api/workspaces/${ws}/projects/${made.body.id}`)) as {
        body: { status: string };
      };
      return res.body.status === "ready";
    }, "the project is ready");
    const one = await handed("Begin", "hold", "note.txt", made.body.id);
    await reaches(one.id, "needs_you");
    expect((await booted.sessions.get(one.sessionId))?.worktree).toBeNull();
    await moveTo(one.id, "cancelled");
    await eventually(
      async () => (await booted.sessions.get(one.sessionId))?.status === "ended",
      "the agent stopped",
    );
    expect(booted.sessions.running(one.sessionId)).toBe(false);
  }, 60_000);
});
