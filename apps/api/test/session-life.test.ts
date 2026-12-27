import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingSession } from "@perch/db";
import {
  type CreateSessionParams,
  type Engine,
  EngineError,
  type EngineSession,
  type EngineTurn,
  echoScript,
  FakeEngine,
} from "@perch/engines";
import type { EngineEvent, SessionEvent } from "@perch/events";
import { connectRunner, type RunnerClient } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { findProject, updateProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { createRunner, mintRunnerToken } from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * A session's life (ADR-0213): whatever its engine, its runner or a person does to it, it comes to an
 * end somebody can see, says why, and takes the next turn. The clocks are a second or two here, so
 * that what waits for one of them is not waited for long. The runner is on a socket of its own.
 */

const SILENCE_MS = 1_500;
const INLINE_MS = 3_000;
const AWAY_MS = 1_500;
const PERMISSION_MS = 7_000;
const IDLE_MS = 1_500;
/** What a cancelled engine is given (`GIVE_UP_MS`), and a slow machine on top. */
const STOPS_WITHIN_MS = 9_000;

const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");

/**
 * An engine that does what the first word of a turn says, and mostly not what it is told: `hang` and
 * `ask` never react to a cancel, `quiet` says no more and answers one with `done`.
 */
class Stubborn implements Engine {
  readonly id = "stubborn";
  readonly capabilities = { code: true, tools: true, subagents: false, streaming: true };
  readonly sent: string[] = [];
  readonly opened: CreateSessionParams[] = [];
  readonly closed: string[] = [];
  /** How long it takes to open a session, and whether it can be told to stop. */
  startMs = 0;
  reachable = true;
  /** Whether it can be started at all, and the sessions it has lost and not said so yet. */
  startable = true;
  readonly lost = new Set<string>();
  private readonly told = new Map<string, () => void>();

  async createSession(params: CreateSessionParams): Promise<EngineSession> {
    if (this.startMs > 0) await Bun.sleep(this.startMs);
    if (!this.startable) throw new Error("it could not be started");
    this.opened.push(params);
    return { id: params.sessionId, engineSessionId: `stubborn-${params.sessionId}` };
  }

  async *send(sessionId: string, turn: EngineTurn): AsyncIterable<EngineEvent> {
    if (this.lost.delete(sessionId)) throw new EngineError("unknown session", "unknown_session");
    this.sent.push(turn.text);
    const stopped = new Promise<void>((resolve) => this.told.set(sessionId, resolve));
    const word = turn.text.startsWith("Perch inline edit")
      ? (/^Instruction: (\w+)/m.exec(turn.text)?.[1] ?? "")
      : turn.text.split(" ")[0];
    if (word === "ask") yield { type: "permission", id: "only", tool: "Push", args: {} };
    else yield { type: "text", delta: "at it" };
    if (word === "hang" || word === "ask") await new Promise(() => {});
    if (word === "quiet") await stopped;
    yield { type: "done" };
  }

  async respondPermission(): Promise<void> {}

  async cancel(sessionId: string): Promise<void> {
    if (!this.reachable) throw new Error("the runner connection closed");
    this.told.get(sessionId)?.();
  }

  async close(sessionId: string): Promise<void> {
    this.closed.push(sessionId);
  }
}

const stubborn = new Stubborn();
const sees = new FakeEngine({
  id: "sees",
  takes: ["text", "image"],
  script: (turn) => [
    {
      type: "text",
      delta: (turn.files ?? []).map((one) => `${one.name}:${one.kind}:${one.data}`).join("|"),
    },
    { type: "done" },
  ],
});
const reads = new FakeEngine({ id: "reads", takes: ["text"], script: echoScript });

let booted: Booted;
let running: RunningServer;
let base = "";
let dir = "";
let cookie = "";
let userId = "";
let ws = "";
let project = "";
let runnerId = "";
let token = "";
let client: RunnerClient;

type SessionBody = { id: string; status: string; status_message: string | null; turns: number };

async function call<T = unknown>(path: string, json?: unknown, method?: string) {
  const res = await fetch(`${base}${path}`, {
    method: method ?? (json === undefined ? "GET" : "POST"),
    headers: { cookie, "content-type": "application/json", origin: base },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as T };
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await Bun.sleep(20);
  }
}

const row = async (id: string) => (await call<SessionBody>(`/api/sessions/${id}`)).body;

async function untilStatus(id: string, status: string, ms = 20_000): Promise<SessionBody> {
  let now = await row(id);
  const deadline = Date.now() + ms;
  while (now.status !== status) {
    if (Date.now() > deadline) {
      throw new Error(`stayed ${now.status} (${now.status_message}), not ${status}`);
    }
    await Bun.sleep(20);
    now = await row(id);
  }
  return now;
}

const transcript = async (id: string) =>
  (await call<{ events: { event: SessionEvent }[] }>(`/api/sessions/${id}/events`)).body.events.map(
    (one) => one.event,
  );
const kinds = async (id: string) => (await transcript(id)).map((one) => one.type);
/** What the agent said since the last turn. */
const said = async (id: string) => {
  const all = await transcript(id);
  const from = all.findLastIndex((one) => one.type === "turn");
  return all
    .slice(from)
    .flatMap((one) => (one.type === "text" ? [one.delta] : []))
    .join("");
};
const lastPermission = async (id: string) => {
  const found = (await transcript(id)).findLast((one) => one.type === "permission");
  return found?.type === "permission" ? found.id : "";
};

const sessionsOf = () => `/api/workspaces/${ws}/projects/${project}/sessions`;

async function open(engine: string, extra: Record<string, unknown> = {}): Promise<string> {
  const made = await call<SessionBody>(sessionsOf(), { engine, ...extra });
  expect(made.status, made.text).toBe(201);
  return made.body.id;
}

const send = (id: string, text: string, extra: Record<string, unknown> = {}) =>
  call<{ session: SessionBody }>(`/api/sessions/${id}/turns`, { text, ...extra });

async function turn(id: string, text: string): Promise<string> {
  const sent = await send(id, text);
  expect(sent.status, sent.text).toBe(202);
  await untilStatus(id, "idle");
  return said(id);
}

const stop = async (id: string) =>
  (await call<{ cancelled: boolean }>(`/api/sessions/${id}/cancel`, {})).body;

/** One that nobody watches, as the board, a race and a background run open them. */
async function unattended(engine: string, text: string) {
  const found = await findProject(booted.db.db, ws, project);
  if (!found) throw new Error("no project");
  const session = await booted.sessions.create({
    project: found,
    userId,
    engine,
    unattended: true,
    by: by(),
  });
  await booted.sessions.sendTurn(session, userId, { text }, { by: by() });
  return session.id;
}

const by = () => ({ actor: { type: "user" as const, id: userId }, meta: {} });

/** A lane of the inline editor's on this engine: the latest of somebody's is the one that is used. */
async function lane(engine: string): Promise<string> {
  const found = await findProject(booted.db.db, ws, project);
  if (!found) throw new Error("no project");
  const kind = "inline" as const;
  return (await booted.sessions.create({ project: found, userId, engine, kind, by: by() })).id;
}

async function edit(instruction: string): Promise<string> {
  const found = await findProject(booted.db.db, ws, project);
  if (!found) throw new Error("no project");
  const input = { project: found, userId, path: "a.txt", selection: "one", instruction, by: by() };
  return (await booted.sessions.inlineEdit(input)).replacement;
}

/** The runner as a machine of its owner's, with its agents, on a socket. */
function machine(apiUrl = base): RunnerClient {
  return connectRunner({
    apiUrl,
    token,
    name: "laptop",
    kind: "local",
    ownerUserId: userId,
    reconnect: { minMs: 150, maxMs: 300 },
    portsIntervalMs: 0,
    previewHost: null,
    handlerOptions: {
      projects: { root: dir },
      sessions: {
        agents: { fake: { name: "Fake Agent", command: process.execPath, args: [fixture] } },
        defaultAgent: "fake",
        idleMs: IDLE_MS,
      },
    },
  });
}

const isBack = () => until(() => booted.runners.get(runnerId) !== undefined, "the runner's return");

beforeAll(async () => {
  booted = await bootTestApp(
    {},
    {
      engines: [stubborn, sees, reads],
      runnerChannel: { heartbeatMs: 500 },
      sessions: {
        silenceMs: SILENCE_MS,
        inlineMs: INLINE_MS,
        awayMs: AWAY_MS,
        permissionMs: PERMISSION_MS,
      },
    },
  );
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  dir = mkdtempSync(join(tmpdir(), "perch-session-life-"));
  const signed = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Wren",
      email: "wren-life@perch.test",
      password: "correct horse battery staple",
    }),
  });
  expect(signed.status).toBe(200);
  cookie = signed.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .join("; ");
  userId = (await call<{ id: string }>("/api/me")).body.id;
  ws = (await call<{ id: string }>("/api/workspaces", { name: "Life" })).body.id;
  const runner = await createRunner(booted.db.db, {
    workspaceId: ws,
    kind: "local",
    name: "laptop",
    ownerUserId: userId,
  });
  runnerId = runner.id;
  token = (await mintRunnerToken(booted.db.db, runner.id)).token;
  client = machine();
  await client.registered();
  await isBack();
  project = (
    await call<{ id: string }>(`/api/workspaces/${ws}/projects`, {
      name: "Aviary",
      runner_id: runnerId,
    })
  ).body.id;
  await until(async () => {
    const now = await call<{ status: string }>(`/api/workspaces/${ws}/projects/${project}`);
    return now.body.status === "ready";
  }, "the project");
}, 90_000);

afterAll(async () => {
  await client.close();
  await running.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 30_000);

describe("an agent that is gone is started again by the next turn", () => {
  test("closed for being idle, in a session and in the editor's lane", async () => {
    const id = await open("acp");
    const before = await turn(id, "pid?");
    await lane("acp");
    expect(await edit("uppercase it")).toBe("ONE");
    await Bun.sleep(IDLE_MS + 2_500);
    const after = await turn(id, "pid?");
    expect(after).toMatch(/^pid \d+$/);
    expect(after).not.toBe(before);
    expect(await kinds(id)).not.toContain("error");
    expect(await edit("uppercase it")).toBe("ONE");
  }, 60_000);

  test("died in the middle of a round", async () => {
    const id = await open("acp");
    const before = await turn(id, "pid?");
    await send(id, "crash");
    await untilStatus(id, "error");
    const after = await turn(id, "pid?");
    expect(after).toMatch(/^pid \d+$/);
    expect(after).not.toBe(before);
  }, 60_000);

  test("and where it cannot have what was said before, the transcript says so", async () => {
    const id = await open("acp");
    await turn(id, "hello");
    await send(id, "crash");
    await untilStatus(id, "error");
    // The fixture keeps nothing unless it is given a place to: it is asked, and says it has not.
    await turn(id, "hello");
    const notes = (await transcript(id)).filter((one) => one.type === "tool_result");
    expect(JSON.stringify(notes)).toContain("not in its memory");
  }, 60_000);

  test("a session that is over takes its agent with it", async () => {
    const open_ = () => booted.runners.get(runnerId)?.sessions ?? [];
    const id = await unattended("acp", "pid?");
    await untilStatus(id, "ended");
    await until(() => !open_().includes(id), "the agent's end", 5_000);
    const other = await unattended("stubborn", "go");
    await untilStatus(other, "ended");
    expect(stubborn.closed).toContain(other);
  }, 60_000);
});

describe("Stop ends in stopped, whatever the engine does about it", () => {
  test("one that hangs, one that waits for a yes, and one that cannot be told", async () => {
    for (const [text, status, reachable] of [
      ["hang", "running", true],
      ["ask", "needs_you", true],
      ["ask", "needs_you", false],
    ] as const) {
      const id = await open("stubborn", { prompt: text });
      await untilStatus(id, status);
      const pressed = Date.now();
      stubborn.reachable = reachable;
      try {
        expect(await stop(id)).toEqual({ cancelled: true });
        await untilStatus(id, "stopped", STOPS_WITHIN_MS);
      } finally {
        stubborn.reachable = true;
      }
      expect(Date.now() - pressed).toBeLessThan(STOPS_WITHIN_MS);
      expect((await transcript(id)).at(-1)).toEqual({ type: "done", stopped: true });
      expect(await turn(id, "go")).toBe("at it");
    }
  }, 90_000);

  test("while the agent is being started: the turn is on the transcript, and never sent", async () => {
    stubborn.startMs = 1_000;
    try {
      const id = await open("stubborn");
      const sending = send(id, "never mind this");
      await until(() => booted.sessions.running(id), "the start");
      expect(await stop(id)).toEqual({ cancelled: true });
      expect((await sending).body.session.status).toBe("stopped");
      expect(await kinds(id)).toEqual(["turn", "done"]);
      await Bun.sleep(1_200);
      expect(stubborn.sent).not.toContain("never mind this");
      // What had begun to start is there for the next one.
      expect(await turn(id, "go")).toBe("at it");
      expect(stubborn.opened.filter((one) => one.sessionId === id)).toHaveLength(1);
    } finally {
      stubborn.startMs = 0;
    }
  }, 60_000);

  test("while its agent is started again for a turn it had not got", async () => {
    const id = await open("stubborn");
    expect(await turn(id, "go")).toBe("at it");
    stubborn.lost.add(id);
    stubborn.startMs = 1_000;
    try {
      expect((await send(id, "nor this one")).status).toBe(202);
      await until(() => !stubborn.lost.has(id), "the loss");
      expect(await stop(id)).toEqual({ cancelled: true });
      await untilStatus(id, "stopped", STOPS_WITHIN_MS);
      await Bun.sleep(1_200);
      expect(stubborn.sent).not.toContain("nor this one");
    } finally {
      stubborn.startMs = 0;
    }
    expect(await turn(id, "go")).toBe("at it");
  }, 60_000);

  test("in the moment between the turn being taken and its being sent", async () => {
    const id = await open("stubborn");
    const session = await booted.sessions.get(id);
    if (!session) throw new Error("no session");
    let pressed: { cancelled: boolean } | undefined;
    const off = booted.bus.subscribe("session.status", async (event) => {
      if (event.payload.sessionId !== id || event.payload.status !== "running") return;
      pressed ??= await booted.sessions.cancel(session);
    });
    try {
      await send(id, "not this either");
      await untilStatus(id, "stopped", STOPS_WITHIN_MS);
    } finally {
      off();
    }
    expect(pressed).toEqual({ cancelled: true });
    expect(stubborn.sent).not.toContain("not this either");
    expect(await turn(id, "go")).toBe("at it");
  }, 60_000);

  test("one that fails after that has failed, and was not stopped", async () => {
    const id = await open("stubborn", { prompt: "hang" });
    await untilStatus(id, "running");
    await stop(id);
    await untilStatus(id, "stopped", STOPS_WITHIN_MS);
    stubborn.startable = false;
    try {
      expect((await send(id, "go")).status).toBeGreaterThanOrEqual(400);
    } finally {
      stubborn.startable = true;
    }
    const now = await booted.sessions.get(id);
    expect([now?.status, now?.stoppedAt]).toEqual(["error", null]);
  }, 60_000);

  test("one nobody watches ends, and what it was is still known", async () => {
    const id = await unattended("stubborn", "ask");
    await untilStatus(id, "needs_you");
    expect(await stop(id)).toEqual({ cancelled: true });
    const over = await untilStatus(id, "ended");
    expect(over.status_message).toBe("stopped before it was done");
    expect((await booted.sessions.get(id))?.stoppedAt).toBeInstanceOf(Date);
  }, 60_000);
});

describe("whatever waits has an end, and says what it was", () => {
  test("silence is not an answer, whether or not the engine says done when it is stopped", async () => {
    for (const text of ["quiet", "hang"]) {
      const id = await open("stubborn", { prompt: text });
      const failed = await untilStatus(id, "error");
      expect(failed.status_message).toContain("said nothing for");
      expect(await kinds(id)).toEqual(["turn", "text", "error"]);
      // It is let go of with its round, so the next turn is no round of the one that hangs.
      expect(await turn(id, "go")).toBe("at it");
    }
    const nobody = await unattended("stubborn", "quiet");
    expect((await untilStatus(nobody, "error")).status_message).toContain("said nothing for");
  }, 90_000);

  test("a permission nobody answers", async () => {
    const id = await open("stubborn", { prompt: "ask" });
    await untilStatus(id, "needs_you");
    const failed = await untilStatus(id, "error", PERMISSION_MS + STOPS_WITHIN_MS);
    expect(failed.status_message).toContain("nobody answered");
    expect((await call(`/api/sessions/${id}/permissions/only`, { answer: "allow" })).status).toBe(
      404,
    );
  }, 60_000);

  test("the inline editor's: the request answers, and the lane is free again", async () => {
    const id = await lane("stubborn");
    for (const reachable of [true, false]) {
      stubborn.reachable = reachable;
      const asked = Date.now();
      try {
        await expect(edit("hang")).rejects.toThrow("did not answer in time");
      } finally {
        stubborn.reachable = true;
      }
      expect(Date.now() - asked).toBeLessThan(INLINE_MS + STOPS_WITHIN_MS);
      expect((await row(id)).status).toBe("error");
      await edit("go");
      expect((await row(id)).status).toBe("idle");
    }
    // Its agent's start is part of the wait.
    const slow = await lane("stubborn");
    stubborn.startMs = 2 * INLINE_MS;
    try {
      await expect(edit("go")).rejects.toThrow("did not answer in time");
      expect((await row(slow)).status).toBe("error");
    } finally {
      stubborn.startMs = 0;
    }
  }, 90_000);
});

describe("a runner that goes away in the middle of a round", () => {
  test("for a second: what was said meanwhile is there, and what it asked can be answered", async () => {
    const slow = await open("acp", { prompt: "slow" });
    const asking = await open("acp", { prompt: "edit" });
    await untilStatus(asking, "needs_you");
    await until(async () => (await said(slow)).includes("tick 3 "), "the first ticks");
    await booted.runners.get(runnerId)?.link.close();
    await until(() => booted.runners.get(runnerId) === undefined, "the drop");
    await isBack();
    const permission = await lastPermission(asking);
    await until(
      async () =>
        (await call(`/api/sessions/${asking}/permissions/${permission}`, { answer: "allow" }))
          .status === 200,
      "the answer",
      5_000,
    );
    await untilStatus(asking, "idle");
    await untilStatus(slow, "idle");
    expect(await said(slow)).toBe(Array.from({ length: 100 }, (_, i) => `tick ${i} `).join(""));
    expect(await kinds(slow)).not.toContain("error");
  }, 60_000);

  test("for good: a round that waits for a yes is over too, with the reason", async () => {
    const asking = await open("acp", { prompt: "edit" });
    await untilStatus(asking, "needs_you");
    const here = await open("stubborn");
    await client.close();
    try {
      const over = await untilStatus(asking, "error", AWAY_MS + STOPS_WITHIN_MS);
      expect(over.status_message).toContain("the runner was disconnected for");
      const permission = await lastPermission(asking);
      const late = await call(`/api/sessions/${asking}/permissions/${permission}`, {
        answer: "allow",
      });
      expect(late.status).toBe(404);
      // A turn that cannot be sent is on the transcript with what became of it.
      expect((await send(here, "remember this")).status).toBeGreaterThanOrEqual(400);
      const [turned, failed] = await transcript(here);
      expect(turned).toMatchObject({ type: "turn", text: "remember this" });
      expect(failed?.type).toBe("error");
    } finally {
      client = machine();
      await client.registered();
      await isBack();
    }
    expect(await turn(asking, "pid?")).toMatch(/^pid /);
  }, 60_000);

  test("and one that was made again in its place: its sessions go on there", async () => {
    const id = await open("acp");
    const before = await turn(id, "pid?");
    const next = await createRunner(booted.db.db, {
      workspaceId: ws,
      kind: "local",
      name: "laptop, set up again",
      ownerUserId: userId,
    });
    await client.close();
    await until(() => booted.runners.get(runnerId) === undefined, "the end of the old one");
    runnerId = next.id;
    token = (await mintRunnerToken(booted.db.db, next.id)).token;
    client = machine();
    await client.registered();
    await isBack();
    await updateProject(booted.db.db, project, { runnerId });
    expect(await turn(id, "pid?")).not.toBe(before);
    expect(await kinds(id)).not.toContain("error");
  }, 60_000);
});

describe("one thing at a time", () => {
  test("a turn, a restore, a rejected hunk and a fork refuse each other", async () => {
    const id = await open("acp");
    await turn(id, "seed");
    await turn(id, "spread");
    const { body: diff } = await call<{ files: { path: string; patch: string }[] }>(
      `/api/sessions/${id}/diff?turn=2`,
    );
    expect(diff.files.map((one) => one.path)).toEqual(["notes.txt"]);
    const { sessions } = booted;
    // Not over HTTP, where the second may come once the first is through.
    const ways = {
      turn: (session: CodingSession) =>
        sessions.sendTurn(session, userId, { text: "hello" }, { by: by() }),
      restore: (session: CodingSession) => sessions.restore(session, userId, 2, by()),
      reject: (session: CodingSession) =>
        sessions.applyDecisions(
          session,
          userId,
          2,
          [{ path: "notes.txt", hunk: 0, action: "reject" }],
          by(),
        ),
      fork: (session: CodingSession) => sessions.fork(session, userId, by()),
    };
    for (const [first, second] of [
      // First, while what turn 2 wrote is still there to be taken back.
      ["reject", "turn"],
      ["restore", "turn"],
      ["turn", "restore"],
      ["fork", "restore"],
      ["turn", "fork"],
    ] as const) {
      const session = await sessions.get(id);
      if (!session) throw new Error("no session");
      const [went, refused] = await Promise.allSettled([
        ways[first](session),
        ways[second](session),
      ]);
      expect(went.status, `${first}, then ${second}`).toBe("fulfilled");
      expect(refused, `${first}, then ${second}`).toMatchObject({
        status: "rejected",
        reason: { code: "conflict" },
      });
      await untilStatus(id, "idle");
    }
    const running = await open("stubborn", { prompt: "ask" });
    await untilStatus(running, "needs_you");
    expect((await call(`/api/sessions/${running}/fork`, {})).status).toBe(409);
    expect((await call(`/api/sessions/${running}/checkpoints/1/restore`, {})).status).toBe(409);
    await stop(running);
  }, 120_000);

  test("two first uses of the inline editor make one lane, and one of them is told", async () => {
    const other = (
      await call<{ id: string }>(`/api/workspaces/${ws}/projects`, {
        name: "Lanes",
        runner_id: runnerId,
      })
    ).body.id;
    await until(async () => {
      const now = await call<{ status: string }>(`/api/workspaces/${ws}/projects/${other}`);
      return now.body.status === "ready";
    }, "the project");
    const found = await findProject(booted.db.db, ws, other);
    if (!found) throw new Error("no project");
    const ask = () =>
      booted.sessions.commitMessage({
        project: found,
        userId,
        diff: "+a",
        engine: "stubborn",
        by: by(),
      });
    for (let use = 0; use < 2; use++) {
      const both = await Promise.allSettled([ask(), ask()]);
      expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
      const no = both.find((one) => one.status === "rejected");
      expect(String(no?.status === "rejected" && no.reason)).toContain("already running");
    }
    const lanes = (await booted.sessions.list(ws, other)).length;
    const mine = stubborn.opened.filter((one) => one.projectId === other);
    expect(lanes, "a lane is in no list").toBe(0);
    expect(new Set(mine.map((one) => one.sessionId)).size).toBe(1);
    expect(await kinds(mine[0]?.sessionId ?? "")).not.toContain("error");
  }, 60_000);
});

describe("what a session is opened with, and a turn sent with", () => {
  test("a model profile that is not this workspace's is a 404, and nothing is made", async () => {
    const before = (await booted.sessions.list(ws, project)).length;
    const elsewhere = (await call<{ id: string }>("/api/workspaces", { name: "Elsewhere" })).body
      .id;
    const theirs = await call<{ id: string }>(`/api/workspaces/${elsewhere}/model-profiles`, {
      name: "Theirs",
      provider: "ollama",
      model_id: "gpt",
    });
    expect(theirs.status, theirs.text).toBe(201);
    for (const profile_id of [crypto.randomUUID(), theirs.body.id]) {
      const made = await call(sessionsOf(), {
        engine: "stubborn",
        model: { provider: "ollama", model_id: "gpt", profile_id },
      });
      expect(made.status, made.text).toBe(404);
      expect(made.text).toContain("model profile");
    }
    expect((await booted.sessions.list(ws, project)).length).toBe(before);
  }, 30_000);

  test("a prompt whose agent cannot start is on the transcript", async () => {
    const id = await open("acp", { agent: "nobody", prompt: "a long brief" });
    expect((await row(id)).status).toBe("error");
    expect(
      (await transcript(id)).map((one) => (one.type === "turn" ? one.text : one.type)),
    ).toEqual(["a long brief", "error"]);
    expect((await row(id)).turns).toBe(1);
  }, 30_000);

  test("a fork thinks as hard as the session it copies", async () => {
    const id = await open("stubborn", { reasoning: "high" });
    const fork = await call<{ reasoning: string }>(`/api/sessions/${id}/fork`, {});
    expect(fork.body.reasoning).toBe("high");
  }, 30_000);

  test("attachments go to an engine that takes them, and are refused by name before the turn is stored", async () => {
    const upload = async (name: string, mime: string, body: string | Uint8Array<ArrayBuffer>) => {
      const form = new FormData();
      form.set("file", new File([body], name, { type: mime }));
      const res = await fetch(`${base}/api/workspaces/${ws}/files`, {
        method: "POST",
        headers: { cookie, origin: base },
        body: form,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const log = await upload("log.txt", "text/plain", "line one");
    const shot = await upload(
      "shot.png",
      "image/png",
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        ),
        (one) => one.charCodeAt(0),
      ),
    );
    const zip = await upload("all.zip", "application/zip", new Uint8Array([80, 75, 3, 4, 0, 255]));

    const id = await open("sees");
    expect((await send(id, "look", { attachments: [log, shot] })).status).toBe(202);
    await untilStatus(id, "idle");
    expect(await said(id)).toMatch(/^log\.txt:text:line one\|shot\.png:image:iVBOR/);

    const reader = await open("reads");
    for (const [session, file, why] of [
      [id, zip, "all.zip cannot go with a turn"],
      [reader, shot, "shot.png cannot go with a turn"],
      [await open("stubborn"), log, "log.txt cannot go with a turn"],
      [id, crypto.randomUUID(), "there is no file"],
    ] as const) {
      const before = await kinds(session);
      const refused = await send(session, "look", { attachments: [file] });
      expect(refused.status, refused.text).toBe(422);
      expect(refused.text).toContain(why);
      expect(await kinds(session)).toEqual(before);
      expect((await row(session)).status).toBe("idle");
    }
  }, 60_000);
});
