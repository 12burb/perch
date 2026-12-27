import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodingSession, schema } from "@perch/db";
import { echoScript, FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { insertChannel } from "../src/repos/channels.ts";
import { insertMessage } from "../src/repos/messages.ts";
import { findProject } from "../src/repos/projects.ts";
import {
  claimDecision,
  getRace,
  insertEntrant,
  insertRace,
  listEntrants,
  listRaces,
} from "../src/repos/races.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 3.16 (spec §5.7 "same task on two engines/models side by side; compare diffs, cost,
 * preflight; pick a winner"): the acceptance is that a race finishes with one diff applied and the
 * rest discarded.
 *
 * Two engines, one question, two worktrees. Each writes a real file into its own checkout and each
 * is measured the way a person would measure it — how much it changed, what it cost, what the
 * project's checks made of it — and then the winner's branch lands while the loser's directory
 * goes back.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let cookie = "";
let ws = "";
let project = "";

/**
 * Both engines do the same job and neither is told what the other did. `quick` writes a small
 * correct change; `sprawl` writes a big one that fails the project's checks — which is the case
 * that makes "decided by the checks" mean something.
 *
 * Each one writes into the checkout it was given, the way a real engine would, so what the race
 * measures is a real diff in a real worktree rather than a number the test made up. The
 * directories they write to are kept, because two entrants writing to two different places is the
 * isolation a race depends on.
 */
const wroteIn: string[] = [];

function engine(id: string, lines: number, costUsd: number) {
  return new FakeEngine({
    id,
    script: (_turn, context) => {
      const dir = worktree(context.params.worktree ?? "");
      wroteIn.push(dir);
      // Its own words, so that there is something to commit once another race's header has landed.
      writeFileSync(join(dir, "header.txt"), `by ${context.params.worktree}\n`.repeat(lines));
      git(dir, "add", ".");
      git(dir, "commit", "-m", `${id}: a header`);
      return [
        {
          type: "tool_result",
          id: "w",
          output: "wrote header.txt",
          diff: [
            {
              path: "header.txt",
              patch: `${"+a line\n".repeat(lines)}`,
              additions: lines,
              deletions: 0,
              status: "added",
            },
          ],
        },
        { type: "usage", input: 10, output: 5, costUsd },
        { type: "done" },
      ];
    },
  });
}

/**
 * An engine that stops when the work is done, as a coding agent does: it writes its files and commits
 * nothing. With `slow` it also leaves the project's checks a long time over them.
 */
function writer(id: string, lines: number, costUsd: number, options: { slow?: boolean } = {}) {
  return new FakeEngine({
    id,
    script: (_turn, context) => {
      const dir = worktree(context.params.worktree ?? "");
      writeFileSync(join(dir, "footer.txt"), `by ${id}\n`.repeat(lines));
      if (options.slow) writeFileSync(join(dir, "slow.txt"), "slow\n");
      return [{ type: "usage", input: 10, output: 5, costUsd }, { type: "done" }];
    },
  });
}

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
    {
      engines: [
        engine("quick", 2, 0.1),
        engine("sprawl", 40, 0.9),
        writer("writes", 2, 0.1),
        writer("writes-more", 5, 0.2),
        writer("writes-too-much", 40, 0.3),
        writer("writes-slowly", 3, 0.05, { slow: true }),
        // One that leaves a key in what it wrote, and two that fall over.
        new FakeEngine({
          id: "leaks",
          script: (_turn, context) => {
            const dir = worktree(context.params.worktree ?? "");
            writeFileSync(join(dir, "config.ts"), `const key = "AKIA${"IOSFODNN7QQWERTY"}";\n`);
            return [{ type: "done" }];
          },
        }),
        ...["breaks", "breaks-too"].map(
          (id) =>
            new FakeEngine({ id, script: () => [{ type: "error", message: `${id}: no more` }] }),
        ),
        // An entrant that answers and writes nothing, and one that stops on a permission and
        // stays mid-round until something cancels it (A-sm-24).
        new FakeEngine({ id: "plain", script: echoScript }),
        // One that has written its answer, and then asks: whoever stops it finds half of one.
        new FakeEngine({
          id: "half",
          script: (_turn, context) => {
            const dir = worktree(context.params.worktree ?? "");
            writeFileSync(join(dir, "footer.txt"), "half of a footer\n");
            return [
              { type: "permission", id: "half-1", tool: "fs.write", args: { path: "a.txt" } },
              { type: "done" },
            ];
          },
        }),
        new FakeEngine({
          id: "hold",
          script: () => [
            { type: "permission", id: "hold-1", tool: "fs.write", args: { path: "a.txt" } },
            { type: "done" },
          ],
        }),
      ],
      sessions: { silenceMs: 60_000 },
    },
  );
  projectsDir = mkdtempSync(join(tmpdir(), "perch-race-"));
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

type Entrant = {
  id: string;
  session_id: string | null;
  engine: string;
  branch: string;
  state: string;
  cost_usd: number | null;
  additions: number | null;
  checks_exit_code: number | null;
  detail: string | null;
};
type Race = {
  id: string;
  state: string;
  decided_by: string | null;
  winner_id: string | null;
  entrants: Entrant[];
};

function checkout(): string {
  return join(projectsDir, ws, project);
}

function worktree(branch: string): string {
  return join(`${checkout()}.worktrees`, branch.replace(/\//g, "-"));
}

async function until(check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("it never happened");
}

let raceId = "";

/** An item with a thread for a race to report in, and the race cards posted there. */
async function threaded(title: string) {
  const [user] = await booted.db.db.select().from(schema.users).limit(1);
  const channel = await insertChannel(booted.db.db, {
    workspaceId: ws,
    type: "public",
    name: `races-${crypto.randomUUID().slice(0, 8)}`,
    topic: null,
  });
  const root = await insertMessage(booted.db.db, {
    workspaceId: ws,
    channelId: channel.id,
    authorType: "user",
    authorId: user?.id ?? "",
    blocks: [{ type: "text", text: title }],
  });
  const item = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
    method: "POST",
    json: { title, thread_root_id: root.id },
  })) as { status: number; text: string; body: { id: string } };
  expect(item.status, item.text).toBe(201);
  const cards = async () =>
    (
      await booted.db.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, channel.id))
    )
      .flatMap((one) => one.blocks)
      .filter((one) => one.type === "race_card");
  return { item: item.body.id, cards };
}

describe("race mode (task 3.16)", () => {
  test("a project with checks, and two engines to ask", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-race-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Race" } })) as {
        body: { id: string };
      }
    ).body.id;
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "the-site", source: "empty", default_branch: "main" },
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    project = made.body.id;
    await until(() => existsSync(join(checkout(), ".git")));
    await until(async () => {
      const row = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string };
      };
      return row.body.status === "ready";
    }, 60_000);

    // The project's checks: header.txt must be short. A sprawling answer fails them, which is what
    // lets the checks decide without anybody looking.
    writeFileSync(
      join(checkout(), "check.sh"),
      [
        "#!/bin/sh",
        "[ ! -f slow.txt ] || sleep 4",
        "echo ran >> checks.log",
        "for file in header.txt footer.txt; do",
        "  [ -f $file ] || continue",
        "  lines=$(wc -l < $file)",
        '  [ "$lines" -le 10 ] || { echo "$file is $lines lines, which is too many"; exit 1; }',
        "done",
        "",
      ].join("\n"),
    );
    mkdirSync(join(checkout(), ".perch"), { recursive: true });
    writeFileSync(
      join(checkout(), ".perch", "project.json"),
      JSON.stringify({ run: { check: "sh check.sh" } }, null, 2),
    );
    writeFileSync(join(checkout(), "README.md"), "# the site\n");
    git(checkout(), "add", "-A");
    git(checkout(), "commit", "-m", "first");
    expect(
      (await call(`/api/workspaces/${ws}/projects/${project}/config/reload`, { method: "POST" }))
        .status,
    ).toBe(200);
  }, 180_000);

  test("a race is decided once: the second claim finds it decided already (ADR-0165)", async () => {
    const race = await insertRace(booted.db.db, {
      workspaceId: ws,
      projectId: project,
      prompt: "which is quicker",
    });
    const claims = await Promise.all(
      ["checks", "checks"].map((by) =>
        claimDecision(booted.db.db, race.id, { decidedBy: by as "checks" }),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await getRace(booted.db.db, race.id))?.state).toBe("decided");
    expect(await claimDecision(booted.db.db, race.id, { decidedBy: "checks" })).toBeNull();
  });

  test("the acceptance: a race finishes with one diff applied and the rest discarded", async () => {
    const started = (await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: {
        prompt: "add a header",
        runners: [{ engine: "quick" }, { engine: "sprawl" }],
      },
    })) as { status: number; text: string; body: Race };
    expect(started.status, started.text).toBe(201);
    raceId = started.body.id;
    expect(started.body.entrants.map((one) => one.engine).sort()).toEqual(["quick", "sprawl"]);

    // A branch per engine, and neither is the project checkout: two agents on one repository are
    // only safe because they are looking at two different directories (task 3.14).
    const branches = started.body.entrants.map((one) => one.branch);
    expect(new Set(branches).size).toBe(2);
    expect(new Set(wroteIn).size).toBe(2);
    expect(wroteIn).not.toContain(checkout());

    // Both sessions settle on their own — nobody is at a keyboard for an entrant — and the race
    // measures what each one did as they do.
    await until(async () => {
      const now = (await call(`/api/races/${raceId}`)) as { body: Race };
      return now.body.entrants.every((one) => one.state !== "running");
    }, 120_000);
    await booted.mergeQueue.settled(120_000);

    const decided = ((await call(`/api/races/${raceId}`)) as { body: Race }).body;
    // Nobody looked: the checks decided, because only one answer passes them.
    expect(decided.state).toBe("decided");
    expect(decided.decided_by).toBe("checks");

    const byEngine = new Map(decided.entrants.map((one) => [one.engine, one]));
    expect(byEngine.get("quick")?.state).toBe("won");
    expect(byEngine.get("sprawl")?.state).toBe("discarded");
    expect(decided.winner_id).toBe(byEngine.get("quick")?.id ?? "");

    // The comparison a person would have made is on the record: the diff, the cost, the checks.
    expect(byEngine.get("quick")?.additions).toBe(2);
    expect(byEngine.get("sprawl")?.additions).toBe(40);
    expect(byEngine.get("quick")?.checks_exit_code).toBe(0);
    expect(byEngine.get("sprawl")?.checks_exit_code).not.toBe(0);
    expect(byEngine.get("quick")?.cost_usd).toBeCloseTo(0.1, 2);

    // One diff applied: the winner landed on main through the queue.
    git(checkout(), "checkout", "main");
    expect(git(checkout(), "ls-tree", "--name-only", "HEAD")).toContain("header.txt");
    expect(git(checkout(), "show", "HEAD:header.txt").trim().split("\n")).toHaveLength(2);

    // The rest discarded: the loser's directory is gone, and its branch is still there to look at.
    const loser = byEngine.get("sprawl")?.branch ?? "";
    await until(() => !existsSync(worktree(loser)));
    expect(git(checkout(), "branch", "--list", loser)).toContain(loser);
  }, 300_000);

  /** Starts a race between these engines, on an item when there is one. */
  const race = async (engines: string[], item?: string, at = project): Promise<Race> => {
    const started = (await call(`/api/workspaces/${ws}/projects/${at}/races`, {
      method: "POST",
      json: {
        prompt: "add a footer",
        runners: engines.map((engine) => ({ engine })),
        ...(item ? { work_item_id: item } : {}),
      },
    })) as { status: number; text: string; body: Race };
    expect(started.status, started.text).toBe(201);
    return started.body;
  };
  const raceNow = async (id: string) => ((await call(`/api/races/${id}`)) as { body: Race }).body;
  const entrantOf = async (id: string, engine: string): Promise<Entrant> => {
    const found = (await raceNow(id)).entrants.find((one) => one.engine === engine);
    if (!found) throw new Error(`${engine} is not in the race`);
    return found;
  };
  const isState = (id: string, engine: string, state: string) =>
    until(async () => (await entrantOf(id, engine)).state === state);
  const sessionStatus = async (one: Entrant) =>
    (await booted.sessions.get(one.session_id ?? ""))?.status;

  test("what an engine leaves uncommitted is its answer: measured, landed, and kept when it loses", async () => {
    const { id } = await race(["writes", "writes-too-much"]);
    await until(async () => (await raceNow(id)).state === "decided");
    await booted.mergeQueue.settled(120_000);
    const won = await entrantOf(id, "writes");
    const lost = await entrantOf(id, "writes-too-much");
    expect(won).toMatchObject({ state: "won", additions: 2, checks_exit_code: 0 });
    expect(lost).toMatchObject({ state: "discarded", additions: 40, checks_exit_code: 1 });

    git(checkout(), "checkout", "-q", "main");
    expect(git(checkout(), "show", "main:footer.txt")).toBe("by writes\n".repeat(2));
    expect(git(checkout(), "log", "-1", "--format=%an: %s", "main").trim()).toBe(
      "writes: add a footer",
    );
    // What the engine that lost was thinking is still there to look at.
    await until(() => !existsSync(worktree(lost.branch)));
    expect(git(checkout(), "show", `${lost.branch}:footer.txt`)).toContain("by writes-too-much");
  }, 180_000);

  test("a key in what an engine wrote fails it, and the work stays where it is", async () => {
    const { id } = await race(["leaks", "breaks"]);
    await until(async () => (await raceNow(id)).state === "cancelled");
    const leaked = await entrantOf(id, "leaks");
    expect(leaked).toMatchObject({ state: "failed" });
    expect(leaked.detail).toContain("config.ts, so nothing was committed");
    expect(leaked.detail).not.toContain("QQWERTY");
    expect(git(checkout(), "rev-list", "--count", `main..${leaked.branch}`).trim()).toBe("0");
    const broke = await entrantOf(id, "breaks");
    expect(broke.detail).toContain("no more");
    await until(() => !existsSync(worktree(broke.branch)));
    // Its directory is the only place that work is.
    expect(existsSync(join(worktree(leaked.branch), "config.ts"))).toBe(true);
  }, 120_000);

  test("only an entrant that has finished is picked, and nothing is given up before that", async () => {
    const { id } = await race(["writes-more", "breaks", "hold"]);
    await isState(id, "writes-more", "finished");
    await isState(id, "breaks", "failed");
    const good = await entrantOf(id, "writes-more");
    // What is in its directory is what it is: the checks' own leavings would keep it from landing.
    expect(git(worktree(good.branch), "status", "--porcelain")).toBe("");
    for (const engine of ["breaks", "hold"]) {
      const one = await entrantOf(id, engine);
      const refused = await call(`/api/races/${id}/pick/${one.id}`, { method: "POST" });
      expect(refused.status, refused.text).toBe(409);
    }
    // A queue that will not take the branch leaves the race as it was, too.
    const { add } = booted.mergeQueue;
    booted.mergeQueue.add = async () => {
      throw new Error("no queue in this test");
    };
    try {
      const failed = await call(`/api/races/${id}/pick/${good.id}`, { method: "POST" });
      expect(failed.status).toBeGreaterThanOrEqual(500);
    } finally {
      booted.mergeQueue.add = add;
    }
    const still = await raceNow(id);
    expect(still).toMatchObject({ state: "running", winner_id: null, decided_by: null });
    expect(still.entrants.map((one) => one.state).sort()).toEqual([
      "failed",
      "finished",
      "running",
    ]);
    expect(existsSync(worktree(good.branch))).toBe(true);

    const picked = await call(`/api/races/${id}/pick/${good.id}`, { method: "POST" });
    expect(picked.status, picked.text).toBe(200);
    await booted.mergeQueue.settled(120_000);
    expect(git(checkout(), "show", "main:footer.txt")).toContain("by writes-more");
  }, 180_000);

  test("an entrant still being measured when the race is decided does not open it again", async () => {
    const { item, cards } = await threaded("a slow footer");
    const order: string[] = [];
    const offs = [
      booted.bus.subscribe("race.decided", (event) => {
        order.push(`decided ${event.payload.raceId}`);
      }),
      booted.bus.subscribe("race.entrant_finished", (event) => {
        order.push(`${event.payload.engine} ${event.payload.raceId}`);
      }),
    ];
    try {
      const { id } = await race(["plain", "writes-slowly"], item);
      await isState(id, "plain", "finished");
      const slow = await entrantOf(id, "writes-slowly");
      // Its round is over, and the project's checks are still running over what it wrote.
      await until(async () => (await sessionStatus(slow)) === "ended");
      expect(slow.state).toBe("running");
      const plain = await entrantOf(id, "plain");
      const picked = await call(`/api/races/${id}/pick/${plain.id}`, { method: "POST" });
      expect(picked.status, picked.text).toBe(200);
      // Its directory goes when the checks are done with it, with what it wrote on its branch.
      expect(existsSync(worktree(slow.branch))).toBe(true);
      await until(() => !existsSync(worktree(slow.branch)));
      expect(git(checkout(), "show", `${slow.branch}:footer.txt`)).toContain("by writes-slowly");

      expect((await entrantOf(id, "plain")).state).toBe("won");
      expect((await entrantOf(id, "writes-slowly")).state).toBe("discarded");
      expect(order.filter((one) => one.endsWith(id))).toEqual([`plain ${id}`, `decided ${id}`]);
      const [card] = await cards();
      expect(card).toMatchObject({ state: "decided", decidedBy: "person" });
      await booted.mergeQueue.settled(120_000);
    } finally {
      for (const off of offs) off();
    }
  }, 180_000);

  test("a race nobody can win is over, and anybody may call one off", async () => {
    const lost = await race(["breaks", "breaks-too"]);
    await until(async () => (await raceNow(lost.id)).state === "cancelled");
    for (const one of (await raceNow(lost.id)).entrants) {
      expect(one.state).toBe("failed");
      await until(() => !existsSync(worktree(one.branch)));
    }

    const { id } = await race(["writes-more", "hold"]);
    await isState(id, "writes-more", "finished");
    const hold = await entrantOf(id, "hold");
    await until(async () => (await sessionStatus(hold)) === "needs_you");
    const off = await call(`/api/races/${id}/cancel`, { method: "POST" });
    expect(off.status, off.text).toBe(200);
    const over = off.body as Race;
    expect(over.state).toBe("cancelled");
    expect(over.entrants.map((one) => one.state)).toEqual(["discarded", "discarded"]);
    // The one that was working is stopped, and both give their directories back.
    await until(async () => (await sessionStatus(hold)) === "ended");
    for (const one of over.entrants) await until(() => !existsSync(worktree(one.branch)));
    const again = await call(`/api/races/${id}/cancel`, { method: "POST" });
    expect(again.status).toBe(409);
    const pick = await call(`/api/races/${id}/pick/${over.entrants[0]?.id}`, { method: "POST" });
    expect(pick.status).toBe(409);
  }, 120_000);

  test("a race a restart left behind goes on", async () => {
    // Two sessions that ended with nobody there to measure them: their process stopped first.
    const row = await findProject(booted.db.db, ws, project);
    const [user] = await booted.db.db.select().from(schema.users).limit(1);
    if (!row || !user) throw new Error("no project or user");
    const by = { actor: { type: "user" as const, id: user.id }, meta: {} };
    const left = async (state: "running" | "decided") => {
      const old = await insertRace(booted.db.db, {
        workspaceId: ws,
        projectId: project,
        prompt: "add a footer",
        createdBy: user.id,
      });
      const entrants = [];
      for (const engine of ["writes", "writes-more"]) {
        const branch = `perch/race-${old.id.slice(-8)}/${engine}`;
        const session = await booted.sessions.create({
          project: row,
          userId: user.id,
          engine,
          worktree: branch,
          unattended: true,
          by,
        });
        await booted.sessions.sendTurn(session, user.id, { text: "add a footer" }, { by });
        await until(async () => (await booted.sessions.get(session.id))?.status === "ended");
        entrants.push(
          await insertEntrant(booted.db.db, {
            raceId: old.id,
            branch,
            engine,
            sessionId: session.id,
            ...(state === "decided" ? { state: "finished", filesChanged: null } : {}),
          }),
        );
      }
      return { old, entrants };
    };
    const halfway = await left("running");
    await booted.races.resume();
    await until(async () => (await raceNow(halfway.old.id)).state === "decided");
    expect((await entrantOf(halfway.old.id, "writes")).state).toBe("won");
    await booted.mergeQueue.settled(120_000);

    // Or it had been decided, and that was all that was written down.
    const decided = await left("decided");
    const winner = decided.entrants[1];
    await claimDecision(booted.db.db, decided.old.id, {
      winnerId: winner?.id ?? "",
      decidedBy: "person",
      decidedAt: new Date(),
    });
    await booted.races.resume();
    await booted.mergeQueue.settled(120_000);
    expect((await entrantOf(decided.old.id, "writes-more")).state).toBe("won");
    expect((await entrantOf(decided.old.id, "writes")).state).toBe("discarded");
    const landed = (await booted.mergeQueue.queue(project)).find(
      (one) => one.branch === winner?.branch,
    );
    expect(landed?.state).toBe("landed");
    expect(git(checkout(), "show", "main:footer.txt")).toContain("by writes-more");
  }, 180_000);

  test("a race takes an item of its own project only", async () => {
    const other = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "elsewhere", source: "empty", default_branch: "main" },
    })) as { body: { id: string } };
    const item = (await call(`/api/workspaces/${ws}/projects/${other.body.id}/work-items`, {
      method: "POST",
      json: { title: "somebody else's" },
    })) as { status: number; text: string; body: { id: string } };
    expect(item.status, item.text).toBe(201);
    const before = await listRaces(booted.db.db, project);
    const refused = await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: {
        prompt: "add a footer",
        runners: [{ engine: "writes" }, { engine: "plain" }],
        work_item_id: item.body.id,
      },
    });
    expect(refused.status, refused.text).toBe(404);
    expect(await listRaces(booted.db.db, project)).toHaveLength(before.length);
  }, 60_000);

  test("a race of one is a session, and a decided race is decided", async () => {
    const tooFew = await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: { prompt: "alone", runners: [{ engine: "quick" }] },
    });
    expect(tooFew.status).toBe(422);

    // Two of the same engine would be two entrants on one branch, which is not a race.
    const twice = await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: { prompt: "again", runners: [{ engine: "quick" }, { engine: "quick" }] },
    });
    expect(twice.status).toBe(422);
    expect(twice.text).toContain("only enter a race once");

    const entrants = ((await call(`/api/races/${raceId}`)) as { body: Race }).body.entrants;
    const loser = entrants.find((one) => one.state === "discarded");
    const again = await call(`/api/races/${raceId}/pick/${loser?.id ?? ""}`, { method: "POST" });
    expect(again.status).toBe(409);
  }, 120_000);

  test("an entrant that somebody stopped has no answer, and what it wrote is on its branch", async () => {
    const { id } = await race(["half", "hold"]);
    const half = await entrantOf(id, "half");
    await until(async () => (await sessionStatus(half)) === "needs_you");
    expect(
      (await call(`/api/sessions/${half.session_id}/cancel`, { method: "POST" })).body,
    ).toEqual({ cancelled: true });
    await isState(id, "half", "failed");
    expect(await entrantOf(id, "half")).toMatchObject({
      detail: "stopped before it was done",
      checks_exit_code: null,
    });
    expect(git(checkout(), "show", `${half.branch}:footer.txt`)).toBe("half of a footer\n");
    const pick = await call(`/api/races/${id}/pick/${half.id}`, { method: "POST" });
    expect(pick.status).toBe(409);
    expect((await raceNow(id)).state).toBe("running");
    await call(`/api/races/${id}/cancel`, { method: "POST" });
  }, 120_000);

  test("picking a winner stops an entrant still mid-round before its worktree goes (A-sm-24)", async () => {
    // What the worktree's session was doing at the moment its directory was taken away.
    const dropped: { sessionId: string; status: string | undefined }[] = [];
    const drop = booted.sessions.dropWorktree.bind(booted.sessions);
    booted.sessions.dropWorktree = async (session: CodingSession, userId: string) => {
      dropped.push({
        sessionId: session.id,
        status: (await booted.sessions.get(session.id))?.status,
      });
      return drop(session, userId);
    };
    try {
      const started = (await call(`/api/workspaces/${ws}/projects/${project}/races`, {
        method: "POST",
        json: { prompt: "tidy the header", runners: [{ engine: "plain" }, { engine: "hold" }] },
      })) as { status: number; text: string; body: Race };
      expect(started.status, started.text).toBe(201);
      const id = started.body.id;
      // `plain` finishes; `hold` is still mid-round, stopped on a permission nobody answers.
      await until(async () => {
        const now = ((await call(`/api/races/${id}`)) as { body: Race }).body;
        return now.entrants.find((one) => one.engine === "plain")?.state === "finished";
      });
      const holding = ((await call(`/api/races/${id}`)) as { body: Race }).body.entrants.find(
        (one) => one.engine === "hold",
      );
      const holdSession = holding?.session_id ?? "";
      await until(async () => (await booted.sessions.get(holdSession))?.status === "needs_you");
      const plain = ((await call(`/api/races/${id}`)) as { body: Race }).body.entrants.find(
        (one) => one.engine === "plain",
      );

      // A person picks while `hold` is still working.
      const picked = await call(`/api/races/${id}/pick/${plain?.id ?? ""}`, { method: "POST" });
      expect(picked.status, picked.text).toBe(200);

      // Its round is cancelled and its session ends; only then does its directory go.
      await until(async () => (await booted.sessions.get(holdSession))?.status === "ended");
      await until(() => !existsSync(worktree(holding?.branch ?? "")));
      const forHold = dropped.filter((one) => one.sessionId === holdSession);
      expect(forHold.length).toBeGreaterThan(0);
      for (const one of forHold) expect(["running", "needs_you"]).not.toContain(one.status);
      await booted.mergeQueue.settled(120_000);
    } finally {
      booted.sessions.dropWorktree = drop;
    }
  }, 180_000);

  test("two races started in the same minute work on different branches", async () => {
    // A UUIDv7 begins with its time, so the start of the id is the same for about a minute.
    const start = async () =>
      (
        (await call(`/api/workspaces/${ws}/projects/${project}/races`, {
          method: "POST",
          json: { prompt: "say hello", runners: [{ engine: "plain" }, { engine: "hold" }] },
        })) as { body: Race }
      ).body;
    const races = [await start(), await start()];
    const branches = races.flatMap((race) => race.entrants.map((one) => one.branch));
    expect(new Set(branches).size).toBe(4);
    for (const race of races) {
      for (const one of race.entrants) {
        if (one.engine !== "hold") continue;
        const holding = one.session_id ?? "";
        await until(async () => (await booted.sessions.get(holding))?.status === "needs_you");
        const session = await booted.sessions.get(holding);
        if (session) await booted.sessions.cancel(session);
      }
    }
    await until(async () => {
      const now = await Promise.all(races.map((race) => listEntrants(booted.db.db, race.id)));
      return now.flat().every((one) => one.state !== "running");
    });
  }, 120_000);

  test("a race in an item's thread posts one card and rewrites it", async () => {
    const [user] = await booted.db.db.select().from(schema.users).limit(1);
    const channel = await insertChannel(booted.db.db, {
      workspaceId: ws,
      type: "public",
      name: `races-${Date.now()}`,
      topic: null,
    });
    const root = await insertMessage(booted.db.db, {
      workspaceId: ws,
      channelId: channel.id,
      authorType: "user",
      authorId: user?.id ?? "",
      blocks: [{ type: "text", text: "make a header" }],
    });
    const item = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
      method: "POST",
      json: { title: "a header", thread_root_id: root.id },
    })) as { status: number; text: string; body: { id: string; identifier: string } };
    expect(item.status, item.text).toBe(201);
    // The item was started before, so its own branch is there: git takes no branch below another.
    git(checkout(), "branch", `perch/${item.body.identifier.toLowerCase()}`);
    // An open channel reads what an event names and nothing else (ADR-0208).
    const said: { type: string; messageId: string }[] = [];
    const quiet = booted.bus.subscribeTopic(`ws:${ws}`, (event) => {
      if (event.type !== "message.created" && event.type !== "message.updated") return;
      said.push({ type: event.type, ...(event.payload as { messageId: string }) });
    });
    const started = (await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: {
        prompt: "add a header",
        work_item_id: item.body.id,
        runners: [{ engine: "plain" }, { engine: "quick" }],
      },
    })) as { status: number; text: string; body: Race };
    expect(started.status, started.text).toBe(201);
    await until(async () => {
      const now = await listEntrants(booted.db.db, started.body.id);
      return now.every((one) => one.state !== "running");
    });
    expect((await listEntrants(booted.db.db, started.body.id)).map((one) => one.detail)).toEqual([
      null,
      null,
    ]);
    // Racing the same item again starts afresh, not on top of what the last race's losers wrote.
    const again = (await call(`/api/workspaces/${ws}/projects/${project}/races`, {
      method: "POST",
      json: {
        prompt: "add a header, shorter",
        work_item_id: item.body.id,
        runners: [{ engine: "plain" }, { engine: "quick" }],
      },
    })) as { status: number; text: string; body: Race };
    expect(again.status, again.text).toBe(201);
    const before = new Set(started.body.entrants.map((one) => one.branch));
    expect(again.body.entrants.filter((one) => before.has(one.branch))).toEqual([]);
    await until(async () => {
      const now = await listEntrants(booted.db.db, again.body.id);
      return now.every((one) => one.state !== "running");
    });
    const cards = (
      await booted.db.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, channel.id))
    ).filter((one) => one.blocks[0]?.type === "race_card");
    expect(cards).toHaveLength(2);
    // Its races are asked for by the item, whatever else was raced on the project since.
    const its = (await call(
      `/api/workspaces/${ws}/projects/${project}/races?work_item_id=${item.body.id}`,
    )) as { body: { races: Race[] } };
    expect(its.body.races.map((one) => one.id)).toEqual([again.body.id, started.body.id]);
    quiet();
    // Each card is announced once, and again every time it says something else.
    for (const card of cards) {
      const about = said.filter((one) => one.messageId === card.id).map((one) => one.type);
      expect(about.filter((type) => type === "message.created")).toHaveLength(1);
      expect(about.filter((type) => type === "message.updated").length).toBeGreaterThan(1);
    }
  }, 120_000);
});
