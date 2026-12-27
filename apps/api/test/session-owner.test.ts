import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerLink } from "@perch/events";
import { connectRunner, type RunnerClient } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { getBot } from "../src/repos/bots.ts";
import { insertConnection, upsertGrant } from "../src/repos/connections.ts";
import { findProject, updateProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { createRunner, mintRunnerToken } from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Whose engine a session is (ADR-0196; AGENTS.md §1.6 "a local runner refuses requests for users
 * other than its owner"). An engine runs with its owner's uid, home, logins and connections, so
 * only the owner makes it act; everybody else in the workspace reads, stops, and forks. An agent
 * bot's session is asked for by whoever is in the thread: on its owner's own machine only the owner
 * answers it, and on a hosted runner it runs as the bot rather than as anybody.
 *
 * Both halves run over the real `/api/runner` socket, because the runner's own owner check is part
 * of what is being tested.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let localDir = "";
let hostedDir = "";
let homesDir = "";
let wasHomes: string | undefined;
const clients: RunnerClient[] = [];
const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");
const LOGIN = "ANN-PERSONAL-LOGIN-0001";

type Call = { method: string; params: Record<string, unknown> };
/** Everything the api asked a runner to do, by runner. */
const asked = new Map<string, Call[]>();
/** What a runner is not asked in earnest: a push would leave this machine. */
const standIns = new Map<string, unknown>();

beforeAll(async () => {
  booted = await bootTestApp({}, { sessions: { silenceMs: 60_000 } });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  localDir = mkdtempSync(join(tmpdir(), "perch-owner-local-"));
  hostedDir = mkdtempSync(join(tmpdir(), "perch-owner-hosted-"));
  homesDir = mkdtempSync(join(tmpdir(), "perch-owner-homes-"));
  wasHomes = process.env.PERCH_HOMES_DIR;
}, 60_000);

afterAll(async () => {
  if (wasHomes === undefined) delete process.env.PERCH_HOMES_DIR;
  else process.env.PERCH_HOMES_DIR = wasHomes;
  for (const client of clients) await client.close();
  await running.stop();
  for (const dir of [localDir, hostedDir, homesDir]) rmSync(dir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call<T = Record<string, unknown>>(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

type Person = { cookie: string; id: string };
type SessionBody = {
  id: string;
  user_id: string;
  status: string;
  status_message: string | null;
  title: string | null;
};
type Refused = { error: { code: string; message: string; details?: { reason?: string } } };

async function signUp(name: string, email: string): Promise<Person> {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  return { cookie, id: (await call<{ id: string }>("/api/me", cookie)).body.id };
}

/** A workspace Ann made and Bob is an ordinary member of, with a runner and a ready project. */
async function nest(input: {
  name: string;
  ann: Person;
  bob: Person;
  bobEmail: string;
  kind: "local" | "hosted";
}) {
  const { ann, bob } = input;
  const ws = (
    await call<{ id: string }>("/api/workspaces", ann.cookie, { json: { name: input.name } })
  ).body.id;
  const invite = await call<{ accept_url: string }>(`/api/workspaces/${ws}/invites`, ann.cookie, {
    json: { email: input.bobEmail, role: "member" },
  });
  const code = invite.body.accept_url.split("/invite/")[1] ?? "";
  await call(`/api/invites/${code}/accept`, bob.cookie, { method: "POST" });

  const runner = await createRunner(booted.db.db, {
    workspaceId: ws,
    kind: input.kind,
    name: input.name,
    ...(input.kind === "local" ? { ownerUserId: ann.id } : {}),
  });
  const { token } = await mintRunnerToken(booted.db.db, runner.id);
  if (input.kind === "hosted") process.env.PERCH_HOMES_DIR = homesDir;
  else delete process.env.PERCH_HOMES_DIR;
  const client = connectRunner({
    apiUrl: base,
    token,
    name: input.name,
    kind: input.kind,
    ...(input.kind === "local" ? { ownerUserId: ann.id } : {}),
    reconnect: false,
    portsIntervalMs: 0,
    previewHost: null,
    handlerOptions: {
      projects: { root: input.kind === "local" ? localDir : hostedDir },
      sessions: {
        agents: { fake: { name: "Fake Agent", command: process.execPath, args: [fixture] } },
        defaultAgent: "fake",
      },
    },
  });
  clients.push(client);
  await client.registered();
  const link = booted.runners.get(runner.id)?.link as
    | (RunnerLink & { call: (...args: unknown[]) => Promise<unknown> })
    | undefined;
  if (!link) throw new Error("the runner did not register");
  const calls: Call[] = [];
  asked.set(ws, calls);
  const original = link.call.bind(link);
  link.call = (...args: unknown[]) => {
    const method = String(args[0]);
    calls.push({ method, params: args[1] as Record<string, unknown> });
    return standIns.has(method) ? Promise.resolve(standIns.get(method)) : original(...args);
  };

  const project = (
    await call<{ id: string }>(`/api/workspaces/${ws}/projects`, ann.cookie, {
      // Somebody's own machine is theirs to choose (ADR-0205).
      json: { name: "Aviary", ...(input.kind === "local" ? { runner_id: runner.id } : {}) },
    })
  ).body.id;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const row = await call<{ status: string; status_message: string | null }>(
      `/api/workspaces/${ws}/projects/${project}`,
      ann.cookie,
    );
    if (row.body.status === "ready") break;
    if (row.body.status === "error" || Date.now() > deadline) {
      throw new Error(`project ${row.body.status}: ${row.body.status_message}`);
    }
    await Bun.sleep(50);
  }
  return { ws, project, calls };
}

async function open(ws: string, project: string, who: Person, prompt?: string) {
  const res = await call<SessionBody>(
    `/api/workspaces/${ws}/projects/${project}/sessions`,
    who.cookie,
    {
      json: { engine: "acp", ...(prompt ? { prompt } : {}) },
    },
  );
  expect(res.status).toBe(201);
  return res.body;
}

async function untilStatus(who: Person, id: string, status: string): Promise<SessionBody> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await call<SessionBody>(`/api/sessions/${id}`, who.cookie);
    if (res.body.status === status) return res.body;
    if (Date.now() > deadline) {
      throw new Error(
        `session stayed ${res.body.status} (${res.body.status_message}), not ${status}`,
      );
    }
    await Bun.sleep(25);
  }
}

type EventRow = { seq: number; event: { type: string; id?: string; delta?: string } };

async function events(who: Person, id: string): Promise<EventRow[]> {
  return (await call<{ events: EventRow[] }>(`/api/sessions/${id}/events`, who.cookie)).body.events;
}

/** A bot's first turn is sent behind the mention, so the session is idle before it has started. */
async function untilDone(who: Person, id: string): Promise<EventRow[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = await events(who, id);
    if (rows.some((row) => row.event.type === "done" || row.event.type === "error")) return rows;
    if (Date.now() > deadline) throw new Error("the round never ended");
    await Bun.sleep(25);
  }
}

const said = (rows: EventRow[]) => rows.map((row) => row.event.delta ?? "").join("");

async function permissionOf(who: Person, id: string): Promise<string> {
  const found = (await events(who, id)).findLast((row) => row.event.type === "permission");
  return found?.event.id ?? "";
}

type Block = Record<string, unknown> & { type: string; id?: string };
type MessageBody = { id: string; author_type: string; blocks: Block[] };

async function blockIn(ws: string, who: Person, rootId: string, type: string) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = await call<{ messages: MessageBody[] }>(
      `/api/workspaces/${ws}/messages/${rootId}/thread`,
      who.cookie,
    );
    for (const message of rows.body.messages) {
      const block = message.blocks.find((one) => one.type === type);
      if (block) return { message, block };
    }
    if (Date.now() > deadline) throw new Error(`no ${type} in the thread`);
    await Bun.sleep(50);
  }
}

/** Ann's agent bot, in a room both of them are in. */
async function dawnIn(
  ws: string,
  ann: Person,
  bob: Person,
  ships = false,
): Promise<{ bot: string; room: string }> {
  const room = (
    await call<{ id: string }>(`/api/workspaces/${ws}/channels`, ann.cookie, {
      json: { type: "public", name: "build" },
    })
  ).body.id;
  await call(`/api/workspaces/${ws}/channels/${room}/members`, bob.cookie, { json: {} });
  const bot = (
    await call<{ id: string }>(`/api/workspaces/${ws}/bots`, ann.cookie, {
      json: {
        handle: "dawn",
        name: "Dawn",
        visibility: "workspace",
        spec: {
          persona: "You do the work.",
          engine: "acp",
          projects: ["Aviary"],
          pullRequest: ships,
          triggers: [{ on: "mention" }],
        },
      },
    })
  ).body.id;
  const installed = await call(`/api/workspaces/${ws}/bots/${bot}/install`, ann.cookie, {
    json: { channel_id: room },
  });
  expect(installed.status).toBe(200);
  return { bot, room };
}

/** What a new project does not have yet, and a bot's branch starts from. */
function firstCommit(dir: string): void {
  const as = ["-c", "user.name=Ann", "-c", "user.email=ann@perch.test"];
  const made = Bun.spawnSync(["git", ...as, "commit", "--allow-empty", "-m", "first"], {
    cwd: dir,
  });
  expect(made.exitCode, made.stderr.toString()).toBe(0);
}

/**
 * Has the project's own tests run after its agent's rounds. In the row, as somebody allowed it, and in
 * the file, which Perch reads again when the runner says that something changed there.
 */
async function testsItsWork(ws: string, project: string): Promise<void> {
  const config = { run: { test: "true" }, background: { testLoop: { attempts: 1 } } };
  await updateProject(booted.db.db, project, { config });
  const dir = join(hostedDir, ws, project, ".perch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "project.json"), JSON.stringify(config));
}

/** The room `dawnIn` made. */
async function buildRoom(ws: string): Promise<string> {
  const rooms = await call<{ channels: { id: string; name: string | null }[] }>(
    `/api/workspaces/${ws}/channels`,
    bob.cookie,
  );
  return rooms.body.channels.find((one) => one.name === "build")?.id ?? "";
}

async function mention(ws: string, room: string, who: Person, text: string) {
  const res = await call<MessageBody>(
    `/api/workspaces/${ws}/channels/${room}/messages`,
    who.cookie,
    {
      json: { text: `<@dawn> ${text}` },
    },
  );
  expect(res.status).toBe(201);
  await booted.bots.settled();
  const { block } = await blockIn(ws, who, res.body.id, "session_card");
  return { rootId: res.body.id, sessionId: String(block.sessionId) };
}

let ann: Person;
let bob: Person;

describe("a session on its owner's own machine (ADR-0196)", () => {
  let ws = "";
  let project = "";
  let calls: Call[] = [];
  let sessionId = "";

  beforeAll(async () => {
    ann = await signUp("Ann", "ann-owner@perch.test");
    bob = await signUp("Bob", "bob-owner@perch.test");
    ({ ws, project, calls } = await nest({
      name: "Local Nest",
      ann,
      bob,
      bobEmail: "bob-owner@perch.test",
      kind: "local",
    }));
  }, 60_000);

  test("another member's turn is refused, and nothing reaches the runner", async () => {
    sessionId = (await open(ws, project, ann, "hello")).id;
    await untilStatus(ann, sessionId, "idle");
    const before = calls.length;
    const refused = await call<Refused>(`/api/sessions/${sessionId}/turns`, bob.cookie, {
      json: { text: "edit" },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: "forbidden",
      details: { reason: "session_owner" },
    });
    expect(calls.slice(before)).toEqual([]);
    // Refused before anything was written: no turn, no error, and the session is as it was.
    const after = await call<SessionBody>(`/api/sessions/${sessionId}`, ann.cookie);
    expect(after.body.status).toBe("idle");
    expect((await events(ann, sessionId)).filter((row) => row.event.type === "turn")).toHaveLength(
      1,
    );
  }, 60_000);

  test("a round that waits for its owner can be stopped and forked, and the refusals say so", async () => {
    // Ann is away and her agent waits on her. Bob is told to fork, and then what is in the way.
    const mine = await open(ws, project, ann, "edit notes");
    await untilStatus(ann, mine.id, "needs_you");
    const permission = await permissionOf(ann, mine.id);
    const answer = await call<Refused>(
      `/api/sessions/${mine.id}/permissions/${permission}`,
      bob.cookie,
      { json: { answer: "allow" } },
    );
    expect(answer.body.error.message).toContain("fork it");
    expect(answer.body.error.message).toContain("stop");
    const fork = () =>
      call<SessionBody & Refused>(`/api/sessions/${mine.id}/fork`, bob.cookie, { method: "POST" });
    const early = await fork();
    expect(early.status).toBe(409);
    expect(early.body.error.message).toContain("anybody here may stop it");
    // Which is so.
    await call(`/api/sessions/${mine.id}/cancel`, bob.cookie, { method: "POST" });
    await untilStatus(ann, mine.id, "stopped");
    expect((await fork()).status).toBe(201);
  }, 60_000);

  test("another member cannot answer its permission prompt; its owner can", async () => {
    await call(`/api/sessions/${sessionId}/turns`, ann.cookie, { json: { text: "edit notes" } });
    await untilStatus(ann, sessionId, "needs_you");
    const permission = await permissionOf(ann, sessionId);
    const refused = await call<Refused>(
      `/api/sessions/${sessionId}/permissions/${permission}`,
      bob.cookie,
      { json: { answer: "allow" } },
    );
    expect(refused.status).toBe(403);
    expect(refused.body.error.details?.reason).toBe("session_owner");
    expect(calls.some((one) => one.method === "session.permission")).toBe(false);
    expect((await call<SessionBody>(`/api/sessions/${sessionId}`, ann.cookie)).body.status).toBe(
      "needs_you",
    );
    expect(existsSync(join(localDir, ws, project, "notes.txt"))).toBe(false);

    const answered = await call(
      `/api/sessions/${sessionId}/permissions/${permission}`,
      ann.cookie,
      {
        json: { answer: "allow" },
      },
    );
    expect(answered.status).toBe(200);
    await untilStatus(ann, sessionId, "idle");
    const sent = calls.find((one) => one.method === "session.permission");
    expect(sent?.params.user_id).toBe(ann.id);
  }, 60_000);

  test("nor restore it, take its hunks back out, or change how it thinks", async () => {
    const before = calls.length;
    const asBob: [string, { method?: string; json?: unknown }][] = [
      [`/api/sessions/${sessionId}/checkpoints/1/restore`, { method: "POST" }],
      [
        `/api/sessions/${sessionId}/diff/apply`,
        { json: { decisions: [{ path: "notes.txt", hunk: 0, action: "reject" }] } },
      ],
      [`/api/sessions/${sessionId}`, { method: "PATCH", json: { reasoning: "high" } }],
    ];
    for (const [path, init] of asBob) {
      const refused = await call<Refused>(path, bob.cookie, init);
      expect(refused.status, path).toBe(403);
      expect(refused.body.error.details?.reason, path).toBe("session_owner");
    }
    expect(calls.slice(before)).toEqual([]);
  }, 60_000);

  test("reading, naming and stopping it stay everybody's", async () => {
    expect((await events(bob, sessionId)).length).toBeGreaterThan(0);
    const renamed = await call<SessionBody>(`/api/sessions/${sessionId}`, bob.cookie, {
      method: "PATCH",
      json: { title: "Notes" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.title).toBe("Notes");

    await call(`/api/sessions/${sessionId}/turns`, ann.cookie, { json: { text: "slow" } });
    await untilStatus(ann, sessionId, "running");
    const stopped = await call<{ cancelled: boolean }>(
      `/api/sessions/${sessionId}/cancel`,
      bob.cookie,
      { method: "POST" },
    );
    expect(stopped.body).toEqual({ cancelled: true });
    await untilStatus(ann, sessionId, "stopped");
  }, 60_000);

  test("a fork is the forker's own, and the machine still serves only its owner", async () => {
    const forked = await call<SessionBody>(`/api/sessions/${sessionId}/fork`, bob.cookie, {
      method: "POST",
    });
    expect(forked.status).toBe(201);
    expect(forked.body.user_id).toBe(bob.id);
    const refused = await call<Refused>(`/api/sessions/${forked.body.id}/turns`, bob.cookie, {
      json: { text: "edit" },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain("serves its owner only");
  }, 60_000);

  test("an agent bot's prompt on that machine is its owner's to answer, wherever it is shown", async () => {
    const { room } = await dawnIn(ws, ann, bob);
    const { rootId, sessionId: botSession } = await mention(ws, room, bob, "edit the notes");
    await untilStatus(ann, botSession, "needs_you");
    const { message, block } = await blockIn(ws, bob, rootId, "approve_deny");
    // The card says whose answer it waits for, so nobody presses a button that is refused.
    expect(block.only).toEqual({ id: ann.id, name: "Ann" });
    const before = calls.filter((one) => one.method === "session.permission").length;

    const inThread = await call<Refused>(
      `/api/workspaces/${ws}/messages/${message.id}/interactions`,
      bob.cookie,
      { json: { block_id: block.id, values: { decision: "approved" } } },
    );
    expect(inThread.status).toBe(403);
    const inPane = await call(
      `/api/sessions/${botSession}/permissions/${await permissionOf(bob, botSession)}`,
      bob.cookie,
      { json: { answer: "allow" } },
    );
    expect(inPane.status).toBe(403);
    await Bun.sleep(200);
    expect(calls.filter((one) => one.method === "session.permission")).toHaveLength(before);
    expect((await call<SessionBody>(`/api/sessions/${botSession}`, ann.cookie)).body.status).toBe(
      "needs_you",
    );
    // The question is still open for the person it is for.
    const answered = await call(
      `/api/workspaces/${ws}/messages/${message.id}/interactions`,
      ann.cookie,
      { json: { block_id: block.id, values: { decision: "approved" } } },
    );
    expect(answered.status).toBe(200);
    await untilStatus(ann, botSession, "idle");
  }, 90_000);

  test("what a bot does there is pushed with a connection that machine may hold", async () => {
    // ADR-0200: a member's own machine is not given somebody else's token, the workspace's included.
    await updateProject(booted.db.db, project, { repoUrl: "https://github.com/acme/aviary" });
    firstCommit(join(localDir, ws, project));
    const connection = (ownerType: "user" | "workspace", ownerId: string) =>
      insertConnection(booted.db.db, {
        workspaceId: ws,
        ownerType,
        ownerId,
        provider: "github",
        kind: "token",
        ciphertext: new Uint8Array([1]),
        scopes: [],
        expiresAt: null,
        metadata: {},
      });
    // The workspace's was made by Bob, and it is what the guess would take first.
    const shared = await connection("workspace", bob.id);
    const own = await connection("user", ann.id);
    const { tokenFor, repositoryToken } = booted.connections;
    booted.connections.tokenFor = async (row) => `token-of-${row.id}`;
    booted.connections.repositoryToken = async () => {
      throw new Error("no provider in this test");
    };
    standIns.set("git.push", { pushed: true, branch: "dawn/x", remote: "origin", output: "" });
    try {
      const bots = (
        await call<{ bots: { id: string; spec: object }[] }>(
          `/api/workspaces/${ws}/bots`,
          ann.cookie,
        )
      ).body.bots;
      const dawn = bots[0];
      if (!dawn) throw new Error("no bot");
      const pushedWith = async (connectionInSpec?: string) => {
        const patched = await call(`/api/workspaces/${ws}/bots/${dawn.id}`, ann.cookie, {
          method: "PATCH",
          json: {
            spec: {
              ...dawn.spec,
              pullRequest: true,
              ...(connectionInSpec ? { connection: connectionInSpec } : {}),
            },
          },
        });
        expect(patched.status).toBe(200);
        // Something to ship each time, on a branch of its own.
        const from = calls.length;
        const { rootId, sessionId: shipped } = await mention(
          ws,
          await buildRoom(ws),
          ann,
          "seed the notes",
        );
        await untilDone(ann, shipped);
        const { block } = await blockIn(ws, ann, rootId, "diff_card");
        const push = calls.slice(from).find((one) => one.method === "git.push");
        const auth = push?.params.auth as { token?: string } | undefined;
        return { token: auth?.token, card: String(block.text) };
      };
      expect((await pushedWith()).token).toBe(`token-of-${own.id}`);
      // Named by its provider, the bot means whichever of them would work.
      expect((await pushedWith("github")).token).toBe(`token-of-${own.id}`);
      // Named outright, it is that one or none, and the card says what to do instead.
      const refused = await pushedWith(shared.id);
      expect(refused.token).toBeUndefined();
      expect(refused.card).toContain("use a connection of your own");
    } finally {
      standIns.clear();
      booted.connections.tokenFor = tokenFor;
      booted.connections.repositoryToken = repositoryToken;
    }
  }, 120_000);
});

describe("a session on a hosted runner (ADR-0196)", () => {
  let ws = "";
  let project = "";
  let calls: Call[] = [];
  let bot = "";

  beforeAll(async () => {
    ({ ws, project, calls } = await nest({
      name: "Hosted Nest",
      ann,
      bob,
      bobEmail: "bob-owner@perch.test",
      kind: "hosted",
    }));
    mkdirSync(join(homesDir, ann.id, ".codex"), { recursive: true });
    writeFileSync(join(homesDir, ann.id, ".codex", "auth.json"), LOGIN);
  }, 60_000);

  test("another member never runs with its owner's home and logins", async () => {
    const mine = await open(ws, project, ann, "home?");
    await untilStatus(ann, mine.id, "idle");
    // Ann's own session is in her home, which is what makes the rest of this mean something.
    expect(said(await events(ann, mine.id))).toContain(join(homesDir, ann.id));
    const turns = async () =>
      (await events(ann, mine.id)).filter((row) => row.event.type === "turn").length;
    const before = await turns();
    const refused = await call<Refused>(`/api/sessions/${mine.id}/turns`, bob.cookie, {
      json: { text: "home?" },
    });
    expect(refused.status).toBe(403);
    expect(await turns()).toBe(before);

    // He continues by forking: the fork is his, and so is the home it runs in.
    const forked = await call<SessionBody>(`/api/sessions/${mine.id}/fork`, bob.cookie, {
      method: "POST",
    });
    expect(forked.body.user_id).toBe(bob.id);
    const at = (await events(bob, forked.body.id)).length;
    await call(`/api/sessions/${forked.body.id}/turns`, bob.cookie, { json: { text: "home?" } });
    await untilStatus(bob, forked.body.id, "idle");
    const reply = said((await events(bob, forked.body.id)).slice(at));
    expect(reply).toContain(`home: ${join(homesDir, bob.id)}`);
    expect(reply).toContain("login: none");
  }, 90_000);

  test("an agent bot runs as itself: not its owner's home, logins or personal connections", async () => {
    const connection = (ownerType: "user" | "workspace", ownerId: string, mcpUrl: string) =>
      insertConnection(booted.db.db, {
        workspaceId: ws,
        ownerType,
        ownerId,
        provider: "github",
        kind: "token",
        ciphertext: new Uint8Array([1]),
        scopes: [],
        expiresAt: null,
        metadata: { mcpUrl },
      });
    const personal = await connection("user", ann.id, "https://personal.example/mcp");
    const shared = await connection("workspace", ann.id, "https://shared.example/mcp");
    let room = "";
    ({ bot, room } = await dawnIn(ws, ann, bob, true));
    // What an admin lent the bot, its sessions may use; nothing else of the workspace's.
    await upsertGrant(booted.db.db, {
      connectionId: shared.id,
      subjectType: "bot",
      subjectId: bot,
      allowedTools: ["list_issues"],
      requiresPermission: null,
      channels: null,
      obo: false,
      grantedBy: ann.id,
    });

    const { sessionId } = await mention(ws, room, bob, "home?");
    // Whose session it is to look at, for a pane that says so.
    expect((await call<SessionBody>(`/api/sessions/${sessionId}`, bob.cookie)).body).toMatchObject({
      user_id: ann.id,
      bot_id: bot,
    });
    const reply = said(await untilDone(bob, sessionId));
    expect(reply).toContain(`home: ${join(homesDir, bot)}`);
    expect(reply).not.toContain(LOGIN);

    const created = calls.find(
      (one) => one.method === "session.create" && one.params.session_id === sessionId,
    );
    expect(created?.params.user_id).toBe(bot);
    const servers = (created?.params.mcp_servers ?? []) as { url: string; token: string }[];
    expect(servers.map((one) => one.url.split("/mcp/")[1])).toEqual([shared.id]);

    // And the bearer it was handed opens that one connection and no other.
    const bearer = servers[0]?.token ?? "";
    const reach = (id: string) =>
      fetch(`${base}/mcp/${id}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        }),
      });
    expect((await reach(shared.id)).status).toBe(200);
    expect((await reach(personal.id)).status).toBe(404);
  }, 90_000);

  test("a session an outside bot opens over the Bot API runs as that bot too", async () => {
    const row = await findProject(booted.db.db, ws, project);
    const outside = await getBot(booted.db.db, bot);
    if (!row || !outside) throw new Error("no project or bot");
    const opened = await booted.sessions.openForBot(outside, row, {
      engine: "acp",
      prompt: "home?",
    });
    const reply = said(await untilDone(ann, opened.id));
    expect(reply).toContain(`home: ${join(homesDir, bot)}`);
    expect(reply).not.toContain(LOGIN);
  }, 60_000);

  test("since it is nobody's identity, anybody in the thread may answer it there", async () => {
    // A project that has its agent's work tested: the tests are what the agent wrote, so they run
    // as the agent did, and so does shipping them. With a first commit in it, the bot gets a branch
    // and a directory of its own there, and they are the bot's as well.
    firstCommit(join(hostedDir, ws, project));
    await testsItsWork(ws, project);
    const from = calls.length;
    const { rootId, sessionId } = await mention(ws, await buildRoom(ws), bob, "edit the notes");
    await untilStatus(ann, sessionId, "needs_you");
    const { message, block } = await blockIn(ws, bob, rootId, "approve_deny");
    expect(block.only).toBeUndefined();
    // The pane and the inbox stay the owner's.
    const inPane = await call(
      `/api/sessions/${sessionId}/permissions/${await permissionOf(bob, sessionId)}`,
      bob.cookie,
      { json: { answer: "allow" } },
    );
    expect(inPane.status).toBe(403);
    const answered = await call(
      `/api/workspaces/${ws}/messages/${message.id}/interactions`,
      bob.cookie,
      { json: { block_id: block.id, values: { decision: "approved" } } },
    );
    expect(answered.status).toBe(200);
    await untilStatus(ann, sessionId, "idle");
    const sent = calls.findLast((one) => one.method === "session.permission");
    expect(sent?.params.user_id).toBe(bob.id);

    await blockIn(ws, bob, rootId, "diff_card");
    const worked = calls.slice(from).filter((one) => /^(exec$|git\.|worktree\.)/.test(one.method));
    expect(worked.map((one) => one.method)).toContain("exec");
    expect(worked.map((one) => one.method)).toContain("worktree.create");
    expect(worked.map((one) => one.method)).toContain("worktree.commit");
    expect(worked.map((one) => one.method)).not.toContain("git.commit");
    expect([...new Set(worked.map((one) => one.params.user_id))]).toEqual([bot]);
  }, 90_000);

  test("a personal key stays its owner's: a bot is told, and a fork takes a brain it may use", async () => {
    const by = { actor: { type: "user" as const, id: ann.id }, meta: {} };
    const credential = await booted.brains.addCredential({
      workspaceId: ws,
      userId: ann.id,
      provider: "openai",
      kind: "api_key",
      scope: "user",
      label: "Ann's",
      secret: "sk-ann-personal-000000",
      by,
    });
    const brain = await booted.brains.addProfile({
      workspaceId: ws,
      userId: ann.id,
      name: "Ann's Brain",
      provider: "openai",
      modelId: "gpt-5",
      credentialId: credential.id,
      defaultFor: "code",
      by,
    });
    const from = calls.length;
    const { sessionId } = await mention(ws, await buildRoom(ws), bob, "hello");
    const rows = await untilDone(bob, sessionId);
    expect(JSON.stringify(rows)).toContain("is one person's");
    // What it is told to do is what the next test does.
    expect(JSON.stringify(rows)).toContain("name a brain on a workspace key in its spec");
    expect(calls.slice(from).some((one) => one.method === "session.create")).toBe(false);

    // Ann's own session is on it. Bob's fork of that could never have taken a turn.
    type Forked = SessionBody & { model: { provider: string; profile_id?: string } };
    const mine = await open(ws, project, ann, "hello");
    await untilStatus(ann, mine.id, "idle");
    const fork = (who: Person) =>
      call<Forked>(`/api/sessions/${mine.id}/fork`, who.cookie, { method: "POST" });
    const forked = (await fork(bob)).body;
    expect(forked.model).toMatchObject({ provider: "engine", model_id: "default" });
    const sent = await call(`/api/sessions/${forked.id}/turns`, bob.cookie, {
      json: { text: "hello" },
    });
    expect(sent.status).toBe(202);
    // Hers keeps the brain it was on.
    expect((await fork(ann)).body.model.profile_id).toBe(brain.id);
  }, 90_000);

  test("the brain a bot names is the one its session runs on, and the room's pick before that", async () => {
    // The workspace's default for code is still on Ann's own key, which is what a bot is refused.
    const by = { actor: { type: "user" as const, id: ann.id }, meta: {} };
    const shared = async (name: string, secret: string) => {
      const credential = await booted.brains.addCredential({
        workspaceId: ws,
        userId: ann.id,
        provider: "openai",
        kind: "api_key",
        scope: "workspace",
        label: name,
        secret,
        by,
      });
      return booted.brains.addProfile({
        workspaceId: ws,
        userId: ann.id,
        name,
        provider: "openai",
        modelId: "gpt-5",
        credentialId: credential.id,
        by,
      });
    };
    const team = await shared("Team", "sk-team-workspace-000000");
    const night = await shared("Night", "sk-night-workspace-000000");
    const room = await buildRoom(ws);
    const spec = async (brain: Record<string, unknown> | undefined) => {
      const row = await getBot(booted.db.db, bot);
      const { brain: _was, ...rest } = row?.spec ?? {};
      const patched = await call(`/api/workspaces/${ws}/bots/${bot}`, ann.cookie, {
        method: "PATCH",
        json: { spec: { ...rest, ...(brain ? { brain } : {}) } },
      });
      expect(patched.status).toBe(200);
    };
    const created = async (sessionId: string) => {
      await untilDone(bob, sessionId);
      return calls.find(
        (one) => one.method === "session.create" && one.params.session_id === sessionId,
      )?.params as { user_id: string; env?: Record<string, string> } | undefined;
    };
    type OnBrain = SessionBody & { model: { profile_id?: string } };
    const brainOf = async (id: string) =>
      (await call<OnBrain>(`/api/sessions/${id}`, ann.cookie)).body.model.profile_id;

    await spec({ profile: "Team", pick: true });
    const named = await mention(ws, room, bob, "hello");
    expect(await created(named.sessionId)).toMatchObject({
      user_id: bot,
      env: { OPENAI_API_KEY: "sk-team-workspace-000000" },
    });
    expect(await brainOf(named.sessionId)).toBe(team.id);

    // What the room picked goes first, as it does for a bot that answers from a model.
    const picked = await call(`/api/workspaces/${ws}/bots/${bot}/install/${room}`, bob.cookie, {
      method: "PATCH",
      json: { brain: "Night" },
    });
    expect(picked.status).toBe(200);
    const there = await mention(ws, room, bob, "hello");
    expect((await created(there.sessionId))?.env?.OPENAI_API_KEY).toBe("sk-night-workspace-000000");
    expect(await brainOf(there.sessionId)).toBe(night.id);

    // The same bot over the Bot API, where there is no room to have picked one.
    const project_ = await findProject(booted.db.db, ws, project);
    const row = await getBot(booted.db.db, bot);
    if (!project_ || !row) throw new Error("no project or bot");
    const opened = await booted.sessions.openForBot(row, project_, { engine: "acp", prompt: "hi" });
    expect((await created(opened.id))?.env?.OPENAI_API_KEY).toBe("sk-team-workspace-000000");

    // One that is not here any more is said in the thread, with what to do, and opens nothing.
    await spec({ profile: "Gone" });
    const res = await call<MessageBody>(
      `/api/workspaces/${ws}/channels/${room}/messages`,
      bob.cookie,
      {
        json: { text: "<@dawn> hello" },
      },
    );
    await booted.bots.settled();
    const answers = (
      await call<{ messages: MessageBody[] }>(
        `/api/workspaces/${ws}/messages/${res.body.id}/thread`,
        bob.cookie,
      )
    ).body.messages.filter((one) => one.author_type === "bot");
    expect(answers).toHaveLength(1);
    expect(answers[0]?.blocks[0]?.text).toBe(
      "this bot's brain (Gone) is not here; its owner can name another in its spec (brain.profile)",
    );
    await spec(undefined);
  }, 90_000);

  test("a bot's sessions end with the bot: none of them carries on as its owner", async () => {
    // Everything that worked for the bot was the bot's: its uid, its home, its connections. Without
    // it the row would name nobody but Ann, and what the thread asked for would go on in her home.
    await testsItsWork(ws, project);
    const brain = (await booted.brains.profiles(ws)).find((one) => one.name === "Team");
    if (!brain) throw new Error("no brain");
    await booted.brains.setDefault(ws, brain.id, "code", {
      actor: { type: "system" },
      meta: {},
    });
    const room = await buildRoom(ws);
    const idle = await mention(ws, room, bob, "hello");
    await untilDone(bob, idle.sessionId);
    await untilStatus(ann, idle.sessionId, "idle");
    const waiting = await mention(ws, room, bob, "edit the notes");
    await untilStatus(ann, waiting.sessionId, "needs_you");
    const permission = await permissionOf(ann, waiting.sessionId);

    const onItsWay = await booted.sessions.get(idle.sessionId);
    if (!onItsWay) throw new Error("no session");

    const from = calls.length;
    const gone = await call(`/api/workspaces/${ws}/bots/${bot}`, ann.cookie, { method: "DELETE" });
    expect(gone.status).toBe(204);
    for (const { sessionId } of [idle, waiting]) {
      const row = await untilStatus(ann, sessionId, "ended");
      expect(row.status_message).toContain("was deleted");
      // What was said stays, and says how it ended.
      const last = (await events(bob, sessionId)).at(-1)?.event as { message?: string };
      expect(last.message).toContain("Fork it to go on");
    }
    // The agent was told to stop, and nothing it still had to say brings its session back.
    expect(calls.slice(from).map((one) => one.method)).toContain("session.cancel");
    await Bun.sleep(300);
    expect(
      (await call<SessionBody>(`/api/sessions/${waiting.sessionId}`, ann.cookie)).body.status,
    ).toBe("ended");

    const answered = await call(
      `/api/sessions/${waiting.sessionId}/permissions/${permission}`,
      ann.cookie,
      { json: { answer: "allow" } },
    );
    expect(answered.status).toBe(404);
    const turn = await call<Refused>(`/api/sessions/${idle.sessionId}/turns`, ann.cookie, {
      json: { text: "home?" },
    });
    expect(turn.status).toBe(409);
    expect(turn.body.error.message).toContain("fork it");
    // Nor one that had read the session while it was still going.
    await expect(
      booted.sessions.sendTurn(
        onItsWay,
        ann.id,
        { text: "home?" },
        {
          by: { actor: { type: "user", id: ann.id }, meta: {} },
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await booted.sessions.get(idle.sessionId))?.status).toBe("ended");
    // Nothing was done for it as Ann: no turn, and none of the agent's own tests in her home. The
    // project's settings are not the bot's doing: they are read as whoever made the project once the
    // file `testsItsWork` wrote is noticed, which can be as late as here.
    const asAnn = calls.slice(from).filter((one) => one.params.user_id === ann.id);
    expect(asAnn.filter((one) => one.method !== "project.config")).toEqual([]);

    // Hers to go on with, as herself and knowing it.
    const forked = await call<SessionBody>(`/api/sessions/${idle.sessionId}/fork`, ann.cookie, {
      method: "POST",
    });
    expect(forked.status).toBe(201);
    expect(forked.body.user_id).toBe(ann.id);
  }, 90_000);
});
