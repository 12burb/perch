import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { type BusEvent, JSON_RPC_ERRORS } from "@perch/events";
import { connectRunner, type RunnerHandlers } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { insertProject } from "../src/repos/projects.ts";
import { insertSession } from "../src/repos/sessions.ts";
import { type RunningServer, serve } from "../src/server.ts";
import {
  authenticateRunnerToken,
  callBudget,
  createRunner,
  listRunnersForWorkspace,
  mintRunnerToken,
  RUNNER_TOKEN_TTL_MS,
  revokeRunnerToken,
  runnerCall,
  runnerError,
} from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.1 (spec §3.2, §7.6): a runner with a connect token registers over /api/runner within 5 s,
 * heartbeats, answers api → runner requests through its RunnerLink, and goes offline when the socket
 * closes; bad tokens never get a socket.
 */

let booted: Booted;
let running: RunningServer;
let workspaceId = "";
const events: BusEvent[] = [];

beforeAll(async () => {
  booted = await bootTestApp(
    {},
    {
      runnerChannel: {
        heartbeatMs: 100,
        registerTimeoutMs: 1_000,
        requestTimeoutMs: 2_000,
        renewEveryMs: 300,
      },
    },
  );
  booted.bus.subscribe("*", (event) => {
    if (event.type.startsWith("runner.")) events.push(event);
  });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  const [workspace] = await booted.db.db.select().from(schema.workspaces).limit(1);
  if (!workspace) throw new Error("setup created no workspace");
  workspaceId = workspace.id;
}, 60_000);

afterAll(async () => {
  await running.stop();
});

async function runnerRow(id: string) {
  const [row] = await booted.db.db.select().from(schema.runners).where(eq(schema.runners.id, id));
  if (!row) throw new Error("runner row missing");
  return row;
}

async function until(predicate: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > ms) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("runner control channel (task 1.1)", () => {
  test("a launched runner registers within 5 s, heartbeats, serves requests, and goes offline on close", async () => {
    const runner = await createRunner(booted.db.db, {
      workspaceId,
      kind: "hosted",
      name: "pending",
    });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    expect(token.startsWith("prt_")).toBe(true);
    expect((await runnerRow(runner.id)).status).toBe("offline");

    const started = Date.now();
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "hosted-1",
      kind: "hosted",
      reconnect: false,
    });
    const registered = await client.registered();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(registered.runner_id).toBe(runner.id);
    expect(registered.heartbeat_ms).toBe(100);

    // The registry sees it, scoped to its workspace; the row is online with the reported capabilities.
    const entry = booted.runners.get(runner.id);
    expect(entry?.workspaceId).toBe(workspaceId);
    expect(entry?.link.info.name).toBe("hosted-1");
    expect(booted.runners.forWorkspace(workspaceId).map((r) => r.link.id)).toContain(runner.id);
    const row = await runnerRow(runner.id);
    expect(row.status).toBe("online");
    expect(row.name).toBe("hosted-1");
    expect(row.capabilities.platform).toBe(process.platform);
    expect(row.lastSeenAt).not.toBeNull();
    expect(events.map((e) => e.type)).toEqual(["runner.registered", "runner.online"]);
    expect(events[0]?.payload).toMatchObject({ workspaceId, runnerId: runner.id, kind: "hosted" });

    // Heartbeats reach the registry entry.
    await until(() => (entry?.lastHeartbeatAt ?? null) !== null, 2_000);
    expect(entry?.sessions).toEqual([]);

    // An api → runner request goes through the link with a capability token the runner accepts.
    const userId = (await booted.db.db.select().from(schema.users).limit(1))[0]?.id ?? "";
    const link = entry?.link;
    if (!link) throw new Error("no link");
    await expect(
      link.call("ports.list", { workspace_id: workspaceId, user_id: userId }),
    ).resolves.toMatchObject({
      // Real listening ports since task 1.5: this api server's own port is among them.
      ports: expect.arrayContaining([
        expect.objectContaining({ port: Number(new URL(running.url).port) }),
      ]),
    });
    // A method outside §7.6 is refused as "method not found"; an implemented one (fs.read,
    // task 1.5) runs and reports its own failure (no such project on this runner).
    const refused = await link
      .call("mcp.levitate" as "ports.list", { workspace_id: workspaceId, user_id: userId })
      .catch((e: unknown) => e);
    expect((refused as { code: number }).code).toBe(-32601);
    const missing = await link
      .call("fs.read", {
        workspace_id: workspaceId,
        user_id: userId,
        project: workspaceId,
        path: "x",
      })
      .catch((e: unknown) => e);
    expect((missing as { code: number; message: string }).code).toBe(-32603);
    expect((missing as { message: string }).message).toMatch(/project directory does not exist/);

    // Closing the runner's socket detaches it and marks it offline.
    await client.close();
    await until(() => booted.runners.get(runner.id) === undefined, 3_000);
    await until(() => events.some((e) => e.type === "runner.offline"), 3_000);
    expect((await runnerRow(runner.id)).status).toBe("offline");
    expect(booted.runnerChannel.size).toBe(0);
  });

  /** A runner of this test's own, answering with `handlers`, and the link the api has to it. */
  async function answering(name: string, handlers: RunnerHandlers) {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name,
      kind: "hosted",
      reconnect: { minMs: 20, maxMs: 50 },
      portsIntervalMs: 0,
      handlers,
    });
    await client.registered();
    const link = () => {
      const live = booted.runners.get(runner.id)?.link;
      if (!live) throw new Error("no link");
      return live;
    };
    return { runner, client, link };
  }

  test("an answer that is too large fails its own call, and takes nobody else's with it", async () => {
    const big = "x".repeat(1024 * 1024);
    const { runner, client, link } = await answering("large", {
      "fs.list": async () => ({ entries: Array.from({ length: 20 }, () => big) }),
      "ports.list": async () => {
        await Bun.sleep(500);
        return { ports: [] };
      },
    });
    try {
      const first = link();
      const asked = { workspace_id: workspaceId, user_id: workspaceId };
      const others = first.call("ports.list", asked);
      const refused = await first
        .call("fs.list", { ...asked, project: workspaceId, path: "" })
        .catch((e: unknown) => e);
      expect((refused as { code: number }).code).toBe(JSON_RPC_ERRORS.tooLarge);
      expect((refused as Error).message).toMatch(/fs\.list is 20\.1 MB, more than/);
      expect(runnerError(refused)).toMatchObject({
        code: "upstream_failed",
        details: { reason: "too_large" },
      });
      expect(await others).toEqual({ ports: [] });
      expect(booted.runners.get(runner.id)?.link).toBe(first);
    } finally {
      await client.close();
    }
  });

  test("an answer belongs to the call of the connection it was asked on", async () => {
    const { runner, client, link } = await answering("late", {
      exec: async ({ command, timeout }) => {
        await Bun.sleep(timeout);
        return command;
      },
    });
    try {
      const asked = { workspace_id: workspaceId, user_id: workspaceId };
      const before = link();
      const first = before
        .call("exec", { ...asked, command: "one", timeout: 700 })
        .catch((e: Error) => e.message);
      await Bun.sleep(100);
      await before.close();
      expect(await first).toBe("the runner connection closed");
      await until(() => (booted.runners.get(runner.id)?.link ?? before) !== before, 3_000);
      // Under way when the answer to the first one comes, and the first of its own connection too.
      expect(await link().call("exec", { ...asked, command: "two", timeout: 1_200 })).toBe("two");
    } finally {
      await client.close();
    }
  });

  test("what listens on a runner is known again after it reconnects, and is not news", async () => {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name: "ports" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const news: number[] = [];
    const off = booted.bus.subscribe("preview.port_detected", (event) => {
      if (event.payload.runnerId === runner.id) news.push(event.payload.port);
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("up") });
    const port = server.port ?? 0;
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "ports",
      kind: "hosted",
      reconnect: { minMs: 20, maxMs: 50 },
      portsIntervalMs: 100,
    });
    const listed = () =>
      (booted.runners.get(runner.id)?.ports ?? []).some((one) => one.port === port);
    try {
      await client.registered();
      await until(listed, 3_000);
      const before = booted.runners.get(runner.id)?.link;
      await before?.close();
      await until(() => (booted.runners.get(runner.id)?.link ?? before) !== before, 3_000);
      await until(listed, 3_000);
      expect(news.filter((one) => one === port).length).toBeLessThanOrEqual(1);
    } finally {
      off();
      await client.close();
      server.stop(true);
    }
  });

  test("a call on a link whose socket has closed fails at once, not at its timeout", async () => {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name: "gone" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "gone",
      kind: "hosted",
      reconnect: false,
    });
    await client.registered();
    const link = booted.runners.get(runner.id)?.link;
    if (!link) throw new Error("no link");
    await client.close();
    await until(() => booted.runners.get(runner.id) === undefined, 3_000);
    const asked = Date.now();
    const refused = await link
      .call("ports.list", { workspace_id: workspaceId, user_id: workspaceId })
      .catch((e: unknown) => e);
    expect((refused as Error).message).toBe("the runner connection closed");
    expect(Date.now() - asked).toBeLessThan(1_000);
  });

  test("a runner that reconnects while its old socket lingers keeps the new registration (ADR-0163)", async () => {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name: "twice" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const first = connectRunner({
      apiUrl: running.url,
      token,
      name: "first-socket",
      kind: "hosted",
      reconnect: false,
    });
    await first.registered();
    expect(booted.runners.get(runner.id)?.link.info.name).toBe("first-socket");

    // The same runner again, on a new socket, before the old one has gone anywhere.
    const second = connectRunner({
      apiUrl: running.url,
      token,
      name: "second-socket",
      kind: "hosted",
      reconnect: false,
    });
    await second.registered();
    expect(booted.runners.get(runner.id)?.link.info.name).toBe("second-socket");

    // The old socket goes: the registry keeps the new link, and the row stays online.
    await first.close();
    await Bun.sleep(300);
    expect(booted.runners.get(runner.id)?.link.info.name).toBe("second-socket");
    expect((await runnerRow(runner.id)).status).toBe("online");
    const userId = (await booted.db.db.select().from(schema.users).limit(1))[0]?.id ?? "";
    await expect(
      booted.runners
        .get(runner.id)
        ?.link.call("ports.list", { workspace_id: workspaceId, user_id: userId }),
    ).resolves.toMatchObject({ ports: expect.any(Array) });

    await second.close();
    await until(() => booted.runners.get(runner.id) === undefined, 3_000);
    expect((await runnerRow(runner.id)).status).toBe("offline");
  }, 20_000);

  test("a call waits as long as its work, not as long as the link's default (ADR-0163)", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "perch-long-call-"));
    const before = process.env.PERCH_PROJECTS_DIR;
    process.env.PERCH_PROJECTS_DIR = projectsDir;
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name: "slow" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "slow-runner",
      kind: "hosted",
      reconnect: false,
    });
    try {
      await client.registered();
      const link = booted.runners.get(runner.id)?.link;
      if (!link) throw new Error("no link");
      const userId = (await booted.db.db.select().from(schema.users).limit(1))[0]?.id ?? "";
      // The link's default here is 2 s; the command takes 3 and says it may take 6.
      const params = {
        workspace_id: workspaceId,
        user_id: userId,
        command: "sleep 3; echo slept",
        cwd: ".",
        timeout: 6_000,
      };
      expect(callBudget("exec", params)).toBe(36_000);
      expect(
        callBudget("project.setup", {
          workspace_id: workspaceId,
          user_id: userId,
          project: "x",
          source: { kind: "empty" },
        } as never),
      ).toBeGreaterThan(1_200_000);
      expect(
        callBudget("ports.list", { workspace_id: workspaceId, user_id: userId }),
      ).toBeUndefined();
      const bare = await link.call("exec", params).catch((e: unknown) => e as Error);
      expect((bare as Error).message).toContain("timed out after 2000 ms");
      const answered = (await runnerCall(link, "exec", params)) as {
        stdout: string;
        timedOut: boolean;
      };
      expect(answered.timedOut).toBe(false);
      expect(answered.stdout.trim()).toBe("slept");

      // A commit takes as long as the project's own hooks do, and says nothing about it up front.
      const project = Bun.randomUUIDv7();
      const dir = join(projectsDir, workspaceId, project);
      mkdirSync(dir, { recursive: true });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Perch");
      git("config", "user.email", "perch@perch.test");
      writeFileSync(join(dir, "a.txt"), "a\n");
      writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nsleep 3\n", {
        mode: 0o755,
      });
      git("add", "a.txt");
      const committed = await runnerCall(link, "git.commit", {
        workspace_id: workspaceId,
        user_id: userId,
        project,
        message: "slow hooks",
      });
      expect(committed).toMatchObject({ branch: "main", commit: expect.any(String) });
    } finally {
      await client.close();
      if (before === undefined) delete process.env.PERCH_PROJECTS_DIR;
      else process.env.PERCH_PROJECTS_DIR = before;
      rmSync(projectsDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a wrong, revoked, or expired token is refused before the upgrade; a wrong kind is refused at registration", async () => {
    const res = await fetch(`${running.url}/api/runner`, {
      headers: { authorization: "Bearer prt_nope" },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; details: { reason: string } } };
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details.reason).toBe("runner_token_invalid");
    expect((await fetch(`${running.url}/api/runner`)).status).toBe(403);

    const runner = await createRunner(booted.db.db, { workspaceId, kind: "local", name: "laptop" });
    const minted = await mintRunnerToken(booted.db.db, runner.id, { ttlMs: 60_000 });
    expect((await authenticateRunnerToken(booted.db.db, minted.token))?.id).toBe(runner.id);
    expect(
      await authenticateRunnerToken(booted.db.db, minted.token, new Date(Date.now() + 61_000)),
    ).toBeNull();
    expect(await revokeRunnerToken(booted.db.db, runner.id, minted.row.id)).toBe(true);
    expect(await authenticateRunnerToken(booted.db.db, minted.token)).toBeNull();

    const fresh = await mintRunnerToken(booted.db.db, runner.id);
    const client = connectRunner({
      apiUrl: running.url,
      token: fresh.token,
      kind: "hosted",
      reconnect: false,
    });
    await expect(client.registered()).rejects.toThrow(/local runner, not a hosted one/);
    await client.close();
    expect(booted.runners.get(runner.id)).toBeUndefined();
  });

  test("a socket that never registers is closed after the register timeout", async () => {
    const runner = await createRunner(booted.db.db, {
      workspaceId,
      kind: "hosted",
      name: "silent",
    });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const Ctor = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket;
    const ws = new Ctor(`${running.url.replace("http", "ws")}/api/runner`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.onclose = (event) => resolve({ code: event.code, reason: event.reason });
    });
    const result = await closed;
    expect(result.code).toBe(1008);
    expect(result.reason).toContain("runner.register expected");
    expect((await runnerRow(runner.id)).status).toBe("offline");
  });

  test("what is going on in a runner keeps it from being idle, and a session is named (ADR-0205)", async () => {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "hosted", name: "busy" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    const root = mkdtempSync(join(tmpdir(), "perch-busy-"));
    const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "busy",
      kind: "hosted",
      reconnect: false,
      portsIntervalMs: 0,
      handlerOptions: {
        projects: { root },
        sessions: {
          agents: { fake: { name: "Fake", command: process.execPath, args: [fixture] } },
          defaultAgent: "fake",
          // The runner's own word on when a session is over: two seconds after its last round.
          idleMs: 2_000,
        },
      },
    });
    const idleSince = async () => (await runnerRow(runner.id)).idleSince;
    const untilIdle = async (idle: boolean) => {
      const deadline = Date.now() + 10_000;
      while (((await idleSince()) !== null) !== idle) {
        if (Date.now() > deadline) throw new Error(`never ${idle ? "idle" : "busy"}`);
        await Bun.sleep(20);
      }
    };
    try {
      await client.registered();
      await untilIdle(true);
      const link = booted.runners.get(runner.id)?.link;
      if (!link) throw new Error("no link");
      const user_id = (await booted.db.db.select().from(schema.users).limit(1))[0]?.id ?? "";
      const project = Bun.randomUUIDv7();
      mkdirSync(join(root, workspaceId, project), { recursive: true });
      const asked = { workspace_id: workspaceId, user_id };

      const session_id = Bun.randomUUIDv7();
      await runnerCall(
        link,
        "session.create",
        {
          ...asked,
          session_id,
          project,
          engine: "acp",
          model: { provider: "engine", modelId: "default" },
          mode: "build",
        },
        { timeoutMs: 20_000 },
      );
      await until(() => booted.runners.get(runner.id)?.sessions[0] === session_id, 5_000);
      await untilIdle(false);
      // It is closed when nobody has used it for long enough, and then there is nothing.
      await untilIdle(true);
      expect(booted.runners.get(runner.id)?.sessions).toEqual([]);

      // A dev server is no session, and as much of a reason to leave the runner alone.
      await link.call("preview.start", { ...asked, project, command: "sleep 60" });
      await untilIdle(false);
      await link.call("preview.stop", { ...asked, project });
      await untilIdle(true);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("a round an earlier api left waiting for an answer does not keep its runner busy for ever (ADR-0205)", async () => {
    const { db } = booted.db;
    const runner = await createRunner(db, { workspaceId, kind: "hosted", name: "left" });
    const { token } = await mintRunnerToken(db, runner.id);
    const root = mkdtempSync(join(tmpdir(), "perch-left-"));
    const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");
    const user_id = (await db.select().from(schema.users).limit(1))[0]?.id ?? "";
    const project = await insertProject(db, {
      workspaceId,
      key: "left",
      name: "Left",
      source: "empty",
      createdBy: user_id,
    });
    mkdirSync(join(root, workspaceId, project.id), { recursive: true });
    const session = await insertSession(db, {
      workspaceId,
      projectId: project.id,
      runnerId: runner.id,
      userId: user_id,
      engine: "acp",
      model: { provider: "engine", modelId: "default" },
      mode: "build",
      title: null,
    });
    const client = connectRunner({
      apiUrl: running.url,
      token,
      name: "left",
      kind: "hosted",
      reconnect: { minMs: 20, maxMs: 50 },
      portsIntervalMs: 0,
      handlerOptions: {
        projects: { root },
        sessions: {
          agents: { fake: { name: "Fake", command: process.execPath, args: [fixture] } },
          defaultAgent: "fake",
          idleMs: 2_000,
        },
      },
    });
    try {
      await client.registered();
      const link = booted.runners.get(runner.id)?.link;
      if (!link) throw new Error("no link");
      // What the api before this one had going, which this one has no round of.
      let asked = false;
      link.onNotification(({ method, params }) => {
        asked ||=
          method === "session.event" && "event" in params && params.event.type === "permission";
      });
      const ctx = { workspace_id: workspaceId, user_id, session_id: session.id };
      await runnerCall(
        link,
        "session.create",
        {
          ...ctx,
          project: project.id,
          engine: "acp",
          model: { provider: "engine", modelId: "default" },
          mode: "build",
        },
        { timeoutMs: 20_000 },
      );
      await link.call("session.send", { ...ctx, turn: { text: "edit" } });
      await until(() => asked, 10_000);
      // Its runner's own limit does not end it: somebody may still answer.
      await Bun.sleep(3_000);
      expect(booted.runners.get(runner.id)?.sessions).toEqual([session.id]);

      await link.close();
      const now = () => {
        const entry = booted.runners.get(runner.id);
        return entry && entry.link !== link ? entry.sessions : undefined;
      };
      await until(() => now()?.[0] === session.id, 5_000);
      await until(() => now()?.length === 0, 15_000);
      await until(async () => (await runnerRow(runner.id)).idleSince !== null, 5_000);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  async function tokenRow(id: string) {
    const [row] = await booted.db.db
      .select()
      .from(schema.runnerTokens)
      .where(eq(schema.runnerTokens.id, id));
    if (!row) throw new Error("token row missing");
    return row;
  }

  test("a machine that is in use keeps its token: renewed when it connects, and while it stays (ADR-0205)", async () => {
    const day = 24 * 60 * 60_000;
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "remote", name: "box" });
    const minted = await mintRunnerToken(booted.db.db, runner.id, { ttlMs: day });
    const left = async () => (await tokenRow(minted.row.id)).expiresAt.getTime() - Date.now();
    const machine = () =>
      connectRunner({
        apiUrl: running.url,
        token: minted.token,
        name: "box",
        kind: "remote",
        portsIntervalMs: 0,
        reconnect: false,
      });
    const client = machine();
    await client.registered();
    expect(await left()).toBeGreaterThan(RUNNER_TOKEN_TTL_MS - 60_000);

    // Connected for four weeks, the api not restarted once: its heartbeats renew it.
    const almost = new Date(Date.now() + 2 * day);
    await booted.db.db
      .update(schema.runnerTokens)
      .set({ expiresAt: almost })
      .where(eq(schema.runnerTokens.id, minted.row.id));
    const deadline = Date.now() + 5_000;
    while ((await left()) < 3 * day && Date.now() < deadline) await Bun.sleep(50);
    expect(await left()).toBeGreaterThan(RUNNER_TOKEN_TTL_MS - 60_000);

    // One that was connected for longer than its token had, before an api renewed any: what counts is
    // when it was last there, so the upgrade that brings the renewal does not turn it away.
    await client.close();
    const overdue = new Date(Date.now() - 5 * day);
    await booted.db.db
      .update(schema.runnerTokens)
      .set({ expiresAt: overdue })
      .where(eq(schema.runnerTokens.id, minted.row.id));
    const [listed] = await listRunnersForWorkspace(booted.db.db, booted.runners, workspaceId).then(
      (rows) => rows.filter((row) => row.id === runner.id),
    );
    expect(listed?.tokenExpiresAt?.getTime()).toBeGreaterThan(Date.now() + 29 * day);
    const back = machine();
    await back.registered();
    expect(await left()).toBeGreaterThan(RUNNER_TOKEN_TTL_MS - 60_000);
    await back.close();

    // Away for longer than a month it ends, and whoever starts it is told what happened.
    await until(() => !booted.runners.get(runner.id), 5_000);
    await until(async () => (await runnerRow(runner.id)).status === "offline", 5_000);
    await booted.db.db
      .update(schema.runnerTokens)
      .set({ expiresAt: overdue })
      .where(eq(schema.runnerTokens.id, minted.row.id));
    await booted.db.db
      .update(schema.runners)
      .set({ lastSeenAt: new Date(Date.now() - 31 * day) })
      .where(eq(schema.runners.id, runner.id));
    await expect(machine().registered()).rejects.toThrow(/not connected for a month/);
    // Nothing brings back one that was revoked.
    await booted.db.db
      .update(schema.runnerTokens)
      .set({ expiresAt: new Date(Date.now() + day) })
      .where(eq(schema.runnerTokens.id, minted.row.id));
    await revokeRunnerToken(booted.db.db, runner.id, minted.row.id);
    await expect(machine().registered()).rejects.toThrow(/valid runner connect token/);
  }, 30_000);

  test("two machines with one connect token: the first is told, and stops (ADR-0205)", async () => {
    const runner = await createRunner(booted.db.db, { workspaceId, kind: "local", name: "desk" });
    const { token } = await mintRunnerToken(booted.db.db, runner.id);
    events.length = 0;
    const said: string[] = [];
    const machine = (name: string) =>
      connectRunner({
        apiUrl: running.url,
        token,
        name,
        kind: "local",
        portsIntervalMs: 0,
        reconnect: { minMs: 20, maxMs: 50 },
        log: (level, message, fields) =>
          said.push(`${name}: ${level} ${message} ${JSON.stringify(fields ?? {})}`),
      });
    const desk = machine("desk");
    await desk.registered();
    const laptop = machine("laptop");
    await laptop.registered();
    await until(() => desk.status === "closed", 3_000);
    await Bun.sleep(1_000);
    expect(events.filter((event) => event.type === "runner.registered")).toHaveLength(2);
    expect(laptop.status).toBe("online");
    expect(booted.runners.get(runner.id)?.link.info.name).toBe("laptop");
    expect(said.filter((line) => line.startsWith("desk: error")).join()).toContain(
      'another machine connected with this token (\\"laptop\\")',
    );

    // One from before runners said which machine they are: that is another one, too.
    const Ctor = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket;
    const old = new Ctor(`${running.url.replace("http", "ws")}/api/runner`, {
      headers: { authorization: `Bearer ${token}` },
    });
    old.onopen = () =>
      old.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "runner.register",
          params: { name: "old", kind: "local", capabilities: {}, versions: {} },
        }),
      );
    await until(() => laptop.status === "closed", 3_000);
    await until(() => booted.runners.get(runner.id)?.link.info.name === "old", 3_000);
    old.close();
  }, 20_000);
});
