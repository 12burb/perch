import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 3.18 (spec §5.7 "testing loop: failing tests → bounded auto-fix loop with budget"): the
 * acceptance is that an agent breaks a test, is told, and fixes it without anybody typing.
 *
 * Both engines here are stubborn in a useful way. `fixer` writes the wrong answer first and the
 * right one when it is told; `stubborn` writes the wrong answer every time, which is what the
 * bound is for. The tests are a real command run through §7.6's `exec`, in the project's own
 * checkout, so what the loop is holding the agent to is what the project says its tests are.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let cookie = "";
let ws = "";
let channel = "";

function checkout(project: string): string {
  return join(projectsDir, ws, project);
}

/** Where the current project's files go. Set once the project exists. */
let where = "";

/** The directory a session works in: its branch's own, or the project's. */
const worksIn = (branch?: string) =>
  branch ? join(`${where}.worktrees`, branch.replace(/\//g, "-")) : where;

/**
 * An engine that writes an answer into the checkout. `fixer` gets it right the moment it is told
 * anything at all; `stubborn` never does.
 */
function engine(id: string, answers: (round: number) => string) {
  return new FakeEngine({
    id,
    script: (_turn, context) => {
      const answer = answers(context.round);
      writeFileSync(join(worksIn(context.params.worktree), "answer.txt"), `${answer}\n`);
      return [
        {
          type: "tool_result",
          id: `w${context.round}`,
          output: "wrote answer.txt",
          diff: [
            {
              path: "answer.txt",
              patch: `+${answer}\n`,
              additions: 1,
              deletions: 0,
              status: "modified",
            },
          ],
        },
        { type: "usage", input: 5, output: 5, costUsd: 0.01 },
        { type: "done" },
      ];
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
        engine("fixer", (round) => (round <= 1 ? "41" : "42")),
        engine("stubborn", () => "41"),
        // It has written the wrong answer, and is still at it when somebody stops it.
        new FakeEngine({
          id: "asks",
          script: () => {
            writeFileSync(join(where, "answer.txt"), "41\n");
            const diff = { path: "answer.txt", patch: "+41\n", additions: 1, deletions: 0 };
            return [
              { type: "tool_result", id: "w", output: "", diff: [{ ...diff, status: "modified" }] },
              { type: "permission", id: "p", tool: "fs.write", args: {} },
              { type: "done" },
            ];
          },
        }),
      ],
      sessions: { silenceMs: 60_000 },
    },
  );
  projectsDir = mkdtempSync(join(tmpdir(), "perch-loop-"));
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

async function until(check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("it never happened");
}

type Event = { seq: number; event: { type: string; text?: string; userId?: string } };

async function turnsOf(session: string): Promise<string[]> {
  const res = (await call(`/api/sessions/${session}/events`)) as { body: { events: Event[] } };
  return res.body.events
    .filter((one) => one.event.type === "turn")
    .map((one) => one.event.text ?? "");
}

async function status(session: string): Promise<string> {
  const res = (await call(`/api/sessions/${session}`)) as { body: { status: string } };
  return res.body.status;
}

/**
 * A project whose tests want `42` in answer.txt, with the loop turned on. Returns its id, and
 * leaves `where` pointing at its checkout.
 */
async function project(name: string, attempts?: number, test = "sh test.sh"): Promise<string> {
  const made = (await call(`/api/workspaces/${ws}/projects`, {
    method: "POST",
    json: { name, source: "empty", default_branch: "main" },
  })) as { status: number; text: string; body: { id: string } };
  expect(made.status, made.text).toBe(201);
  const id = made.body.id;
  where = checkout(id);
  await until(() => existsSync(join(where, ".git")));
  await until(async () => {
    const row = (await call(`/api/workspaces/${ws}/projects/${id}`)) as {
      body: { status: string };
    };
    return row.body.status === "ready";
  }, 60_000);

  writeFileSync(
    join(where, "test.sh"),
    '#!/bin/sh\ngrep -q "^42$" answer.txt || { echo "answer.txt is not 42"; exit 1; }\n',
  );
  writeFileSync(join(where, "answer.txt"), "42\n");
  mkdirSync(join(where, ".perch"), { recursive: true });
  writeFileSync(
    join(where, ".perch", "project.json"),
    JSON.stringify(
      {
        run: { test },
        background: { testLoop: { ...(attempts === undefined ? {} : { attempts }) } },
      },
      null,
      2,
    ),
  );
  git(where, "add", "-A");
  git(where, "commit", "-m", "first");
  expect(
    (await call(`/api/workspaces/${ws}/projects/${id}/config/reload`, { method: "POST" })).status,
  ).toBe(200);
  return id;
}

describe("the testing loop (task 3.18)", () => {
  test("a workspace and a channel for the runs to report in", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-loop-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Loop" } })) as {
        body: { id: string };
      }
    ).body.id;
    channel = (
      (await call(`/api/workspaces/${ws}/channels`, {
        method: "POST",
        json: { name: "loop", kind: "public" },
      })) as { body: { id: string } }
    ).body.id;
  }, 180_000);

  test("the acceptance: an agent breaks a test, is told, and fixes it without anybody typing", async () => {
    const id = await project("fixable");
    const started = (await call(`/api/workspaces/${ws}/projects/${id}/sessions/background`, {
      method: "POST",
      json: { prompt: "set the answer", engine: "fixer", channel_id: channel },
    })) as { status: number; text: string; body: { id: string } };
    expect(started.status, started.text).toBe(201);
    const session = started.body.id;

    // It finishes by itself, which with a passing test is the end of the loop.
    await until(async () => (await status(session)) === "ended", 120_000);

    const turns = await turnsOf(session);
    // Two turns: the one a person asked for, and the one the loop sent. Nobody typed the second.
    expect(turns).toHaveLength(2);
    expect(turns[0]).toBe("set the answer");
    expect(turns[1]).toContain("sh test.sh");
    expect(turns[1]).toContain("answer.txt is not 42");

    // And the file on disk is the fixed one: the second turn really ran.
    expect(readFileSync(join(checkout(id), "answer.txt"), "utf8").trim()).toBe("42");
  }, 300_000);

  test("the bound: an agent that will not fix it stops and asks a person", async () => {
    const id = await project("stubborn-project", 2);
    const started = (await call(`/api/workspaces/${ws}/projects/${id}/sessions/background`, {
      method: "POST",
      json: { prompt: "set the answer", engine: "stubborn", channel_id: channel },
    })) as { status: number; text: string; body: { id: string } };
    expect(started.status, started.text).toBe(201);
    const session = started.body.id;

    await until(async () => (await status(session)) === "needs_you", 120_000);
    // The first turn, then two the loop sent, and then it stopped asking.
    const turns = await turnsOf(session);
    expect(turns).toHaveLength(3);
    for (const told of turns.slice(1)) expect(told).toContain("answer.txt is not 42");

    // It stays stopped: a bound that is not a bound is an agent burning somebody's money.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await turnsOf(session)).toHaveLength(3);
    expect(await status(session)).toBe("needs_you");

    // And it said so where a person will see it, rather than only in the session.
    const messages = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages?limit=100`,
    )) as { body: { messages: { blocks: Record<string, unknown>[] }[] } };
    const card = messages.body.messages
      .flatMap((one) => one.blocks)
      .find((block) => block.type === "background_card" && block.state === "needs_you");
    expect(card).toBeDefined();
    expect(String(card?.detail ?? "")).toContain("answer.txt is not 42");
  }, 300_000);

  test("a project that says nothing about tests is left alone", async () => {
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "quiet", source: "empty", default_branch: "main" },
    })) as { body: { id: string } };
    const id = made.body.id;
    where = checkout(id);
    await until(async () => {
      const row = (await call(`/api/workspaces/${ws}/projects/${id}`)) as {
        body: { status: string };
      };
      return row.body.status === "ready";
    }, 60_000);

    const started = (await call(`/api/workspaces/${ws}/projects/${id}/sessions/background`, {
      method: "POST",
      json: { prompt: "set the answer", engine: "stubborn", channel_id: channel },
    })) as { body: { id: string } };
    await until(async () => (await status(started.body.id)) === "ended", 120_000);
    expect(await turnsOf(started.body.id)).toHaveLength(1);
  }, 300_000);

  type Item = { id: string; identifier: string; state: string; session_id: string | null };

  const itemNow = async (item: string) =>
    ((await call(`/api/work-items/${item}`)) as { body: Item }).body;

  /** An item of a project's, handed to the agent that never gets it right. */
  async function handed(id: string) {
    const made = (await call(`/api/workspaces/${ws}/projects/${id}/work-items`, {
      method: "POST",
      json: { title: "Set the answer" },
    })) as { status: number; text: string; body: Item };
    expect(made.status, made.text).toBe(201);
    return { item: made.body.id, session: await start(made.body.id), branch: branchOf(made.body) };
  }

  const branchOf = (item: Item) => `perch/${item.identifier.toLowerCase()}`;

  async function start(item: string): Promise<string> {
    const started = (await call(`/api/work-items/${item}/start-session`, {
      method: "POST",
      json: { engine: "stubborn" },
    })) as { status: number; text: string; body: { session_id: string } };
    expect(started.status, started.text).toBe(201);
    return started.body.session_id;
  }

  const close = async (item: string) =>
    expect(
      (await call(`/api/work-items/${item}`, { method: "PATCH", json: { state: "cancelled" } }))
        .status,
    ).toBe(200);

  /** The agent has had its say, and the project's tests are what is running. */
  const underTest = (session: string) =>
    until(async () => {
      const row = await booted.sessions.get(session);
      return row?.statusMessage?.startsWith("running the project's tests") ?? false;
    });

  test("a round that was stopped is not sent back to work", async () => {
    const id = await project("stopped-at-work", 2, "echo ran >> tests.log; sh test.sh");
    const opened = (await call(`/api/workspaces/${ws}/projects/${id}/sessions`, {
      method: "POST",
      json: { engine: "asks", prompt: "set the answer" },
    })) as { body: { id: string } };
    const session = opened.body.id;
    await until(async () => (await status(session)) === "needs_you");
    expect((await call(`/api/sessions/${session}/cancel`, { method: "POST" })).body).toEqual({
      cancelled: true,
    });
    await until(async () => (await status(session)) === "stopped");
    await Bun.sleep(500);
    expect(await turnsOf(session)).toHaveLength(1);
    expect(await status(session)).toBe("stopped");
    expect(existsSync(join(where, "tests.log"))).toBe(false);
  }, 120_000);

  test("while the tests run the session says so, and Stop ends them and all that would follow", async () => {
    const id = await project("stopped-under-test", 2, "sleep 4713; sh test.sh");
    const opened = (await call(`/api/workspaces/${ws}/projects/${id}/sessions`, {
      method: "POST",
      json: { engine: "stubborn", prompt: "set the answer" },
    })) as { status: number; text: string; body: { id: string } };
    expect(opened.status, opened.text).toBe(201);
    const session = opened.body.id;
    await underTest(session);
    // It is not free for a turn, and does not look as if it were.
    expect(await status(session)).toBe("running");
    const early = await call(`/api/sessions/${session}/turns`, {
      method: "POST",
      json: { text: "and another thing" },
    });
    expect(early.status).toBe(409);
    const tests = () =>
      Bun.spawnSync(["pgrep", "-f", "^sleep 4713"]).stdout.toString().trim() !== "";
    await until(tests);
    const pressed = Date.now();
    expect((await call(`/api/sessions/${session}/cancel`, { method: "POST" })).body).toEqual({
      cancelled: true,
    });
    await until(async () => (await status(session)) === "stopped");
    expect(Date.now() - pressed).toBeLessThan(8_000);
    await until(() => !tests());
    await Bun.sleep(200);
    expect(await turnsOf(session)).toHaveLength(1);
    expect(await status(session)).toBe("stopped");
  }, 300_000);

  test("an item closed while the tests run is not sent another turn", async () => {
    const id = await project("closed-under-test", 2, "sleep 2 && sh test.sh");
    const { item, session, branch } = await handed(id);
    // The agent has had its say; what is running is the project's tests.
    await underTest(session);
    expect(booted.sessions.running(session)).toBe(true);
    await close(item);
    await until(async () => (await status(session)) === "ended");
    await until(() => !existsSync(worksIn(branch)));
    expect(await turnsOf(session)).toHaveLength(1);
    expect(await itemNow(item)).toMatchObject({ state: "cancelled", session_id: null });
    // What it wrote is on the branch all the same.
    expect(git(where, "show", `${branch}:answer.txt`).trim()).toBe("41");
  }, 300_000);

  test("an agent the loop gave up on is not at work: its branch can be queued, and its item closed", async () => {
    const id = await project("given-up", 1);
    const { item, session, branch } = await handed(id);
    await until(async () => (await status(session)) === "needs_you");
    await until(() => !booted.sessions.running(session));

    // Somebody queues it anyway: the project's checks have the say, not an agent that has stopped.
    const queued = (await call(`/api/workspaces/${ws}/projects/${id}/merge-queue`, {
      method: "POST",
      json: { work_item_id: item },
    })) as { status: number; text: string; body: { id: string } };
    expect(queued.status, queued.text).toBe(201);
    await booted.mergeQueue.settled(60_000);
    expect((await booted.mergeQueue.entry(queued.body.id))?.failure).toBe("checks");
    await until(async () => (await status(session)) === "needs_you");
    await until(() => !booted.sessions.running(session));

    // No round is going to end by itself here, so closing the item is what ends the session.
    await close(item);
    await until(async () => (await status(session)) === "ended");
    await until(() => !existsSync(worksIn(branch)));
    expect((await itemNow(item)).session_id).toBeNull();
    await call(`/api/work-items/${item}`, { method: "PATCH", json: { state: "backlog" } });
    await start(item);
  }, 300_000);
});
