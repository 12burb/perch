import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCapSecret, mintCap, RUNNER_REPLACED_CLOSE } from "@perch/events";
import type { Server, ServerWebSocket } from "bun";
import { connectRunner, measureLoad, runnerSocketUrl } from "../src/client.ts";
import { removeTree } from "./helpers/tmp.ts";

/**
 * Task 1.1: the runner side of the control channel against a small stand-in for the api: an
 * authenticated upgrade, the register handshake, heartbeats, and every check a request goes through
 * before a handler runs (params, capability token, owner).
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const OWNER = "0190f2d0-0000-7000-8000-0000000000aa";
const OTHER = "0190f2d0-0000-7000-8000-0000000000bb";
const RUNNER_ID = "0190f2d0-0000-7000-8000-0000000000cc";

type Message = {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const win = process.platform === "win32";

type FakeApi = {
  server: Server<undefined>;
  url: string;
  registrations: unknown[];
  notifications: Message[];
  responses: Message[];
  socket: () => ServerWebSocket<undefined>;
  waitFor: (predicate: () => boolean, ms?: number) => Promise<void>;
  request: (method: string, params: Record<string, unknown>, cap?: string) => Promise<Message>;
  stop: () => void;
};

const servers: FakeApi[] = [];
afterEach(() => {
  for (const api of servers.splice(0)) api.stop();
});

function fakeApi(
  options: {
    token?: string;
    refuse?: boolean;
    heartbeatMs?: number;
    port?: number;
    /** Closes the socket on this many registrations instead of answering them. */
    dropRegistrations?: number;
    /** How far this api's clock is from the runner's, in ms; unset, it does not say what time it is. */
    clockOffMs?: number;
  } = {},
): FakeApi {
  let drop = options.dropRegistrations ?? 0;
  const registrations: unknown[] = [];
  const notifications: Message[] = [];
  const responses: Message[] = [];
  let socket: ServerWebSocket<undefined> | null = null;
  const capSecret = generateCapSecret();
  let seq = 100;
  const waiters = new Map<string, (m: Message) => void>();
  const server = Bun.serve<undefined>({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (
        options.refuse ||
        req.headers.get("authorization") !== `Bearer ${options.token ?? "prt_ok"}`
      ) {
        return Response.json(
          { error: { code: "forbidden", message: "this token is no good" }, request_id: "r" },
          { status: 403 },
        );
      }
      // The control channel only: a shell's own stream has nobody at the other end here.
      if (new URL(req.url).pathname !== "/api/runner") return new Response(null, { status: 404 });
      if (srv.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as Message;
        if (message.method === "runner.register" && message.id !== undefined) {
          registrations.push(message.params);
          if (drop > 0) {
            drop -= 1;
            ws.close(1012, "api restarting");
            return;
          }
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                runner_id: RUNNER_ID,
                cap_secret: capSecret,
                heartbeat_ms: options.heartbeatMs ?? 50,
                owner_user_id: OWNER,
                ...(options.clockOffMs === undefined
                  ? {}
                  : { api_time_ms: Date.now() + options.clockOffMs }),
              },
            }),
          );
          return;
        }
        if (message.method) {
          notifications.push(message);
          return;
        }
        responses.push(message);
        const waiter = waiters.get(String(message.id));
        if (waiter) {
          waiters.delete(String(message.id));
          waiter(message);
        }
      },
      close() {
        socket = null;
      },
    },
  });
  const api: FakeApi = {
    server,
    url: `http://127.0.0.1:${server.port}`,
    registrations,
    notifications,
    responses,
    socket: () => {
      if (!socket) throw new Error("no runner connected");
      return socket;
    },
    waitFor: (predicate, ms = 5_000) =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          if (predicate()) resolve();
          else if (Date.now() - started > ms) reject(new Error("timed out waiting"));
          else setTimeout(tick, 10);
        };
        tick();
      }),
    async request(method, params, cap) {
      const id = `${++seq}`;
      const token =
        cap ??
        (await mintCap(capSecret, {
          ws: String(params.workspace_id),
          user: String(params.user_id),
          method,
          exp: Date.now() + (options.clockOffMs ?? 0) + 60_000,
        }));
      const answer = new Promise<Message>((resolve) => waiters.set(id, resolve));
      api
        .socket()
        .send(JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, cap: token } }));
      return answer;
    },
    stop: () => server.stop(true),
  };
  servers.push(api);
  return api;
}

describe("runner client (task 1.1)", () => {
  test("the socket URL comes from the api URL", () => {
    expect(runnerSocketUrl("https://perch.example.com")).toBe("wss://perch.example.com/api/runner");
    expect(runnerSocketUrl("http://127.0.0.1:3000/")).toBe("ws://127.0.0.1:3000/api/runner");
    const load = measureLoad();
    expect(load.cpu).toBeGreaterThanOrEqual(0);
    expect(load.memoryMb).toBeGreaterThanOrEqual(0);
  });

  test("registers with the token, heartbeats on the api's period, and answers checked requests", async () => {
    const api = fakeApi({ heartbeatMs: 30 });
    const statuses: string[] = [];
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      name: "laptop",
      kind: "local",
      ownerUserId: OWNER,
      reconnect: false,
      handlers: {
        "ports.list": async () => ({ ports: [{ port: 5173 }] }),
        exec: async (params) => ({ echoed: params.command }),
      },
    });
    client.onStatus((s) => statuses.push(s));
    const registered = await client.registered();
    expect(registered.runner_id).toBe(RUNNER_ID);
    expect(client.runnerId).toBe(RUNNER_ID);
    expect(client.status).toBe("online");
    const [info] = api.registrations as Array<{
      name: string;
      kind: string;
      capabilities: Record<string, unknown>;
      versions: Record<string, string>;
    }>;
    expect(info?.name).toBe("laptop");
    expect(info?.kind).toBe("local");
    expect(info?.capabilities.platform).toBe(process.platform);
    expect(info?.versions.bun).toBe(Bun.version);

    // Heartbeats: one on registration, then every 30 ms.
    await api.waitFor(
      () => api.notifications.filter((n) => n.method === "runner.heartbeat").length >= 3,
      3_000,
    );
    const beat = api.notifications.find((n) => n.method === "runner.heartbeat")?.params as {
      load: { cpu: number; memoryMb: number };
      sessions: string[];
    };
    expect(beat.sessions).toEqual([]);
    expect(beat.load.memoryMb).toBeGreaterThan(0);

    // A request with a valid capability token for the owner reaches the handler.
    const ok = await api.request("ports.list", { workspace_id: WS, user_id: OWNER });
    expect(ok.result).toEqual({ ports: [{ port: 5173 }] });
    const exec = await api.request("exec", {
      workspace_id: WS,
      user_id: OWNER,
      command: "ls",
      cwd: "/",
      timeout: 1000,
    });
    expect(exec.result).toEqual({ echoed: "ls" });

    // A forged, expired, or mismatched token is refused before any handler runs.
    const forged = await api.request(
      "ports.list",
      { workspace_id: WS, user_id: OWNER },
      "nope.nope",
    );
    expect(forged.error?.code).toBe(-32001);
    const capForOtherMethod = await mintCap(registered.cap_secret, {
      ws: WS,
      user: OWNER,
      method: "fs.read",
      exp: Date.now() + 60_000,
    });
    const mismatched = await api.request(
      "ports.list",
      { workspace_id: WS, user_id: OWNER },
      capForOtherMethod,
    );
    expect(mismatched.error?.code).toBe(-32001);
    expect(mismatched.error?.data).toEqual({ reason: "mismatch" });

    // A local runner serves its owner only, unless a grant is attached.
    const other = await api.request("ports.list", { workspace_id: WS, user_id: OTHER });
    expect(other.error?.code).toBe(-32003);
    const granted = await api.request("ports.list", {
      workspace_id: WS,
      user_id: OTHER,
      grant: "grant-token",
    });
    expect(granted.result).toEqual({ ports: [{ port: 5173 }] });

    // Unknown and unimplemented methods, and bad params.
    const unknown = await api.request("nope.method", { workspace_id: WS, user_id: OWNER });
    expect(unknown.error?.code).toBe(-32601);
    const missing = await api.request("fs.read", {
      workspace_id: WS,
      user_id: OWNER,
      project: WS,
      path: "a",
    });
    expect(missing.error?.code).toBe(-32601);
    const bad = await api.request("exec", { workspace_id: WS, user_id: OWNER, command: "ls" });
    expect(bad.error?.code).toBe(-32602);

    await client.close();
    expect(client.status).toBe("closed");
    expect(statuses).toEqual(["registering", "online", "closed"]);
  });

  test("gives up after the api refuses the upgrade a few times", async () => {
    const api = fakeApi({ refuse: true });
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_bad",
      reconnect: { minMs: 5, maxMs: 10, maxRefusals: 2 },
    });
    // And in the api's own words, which know more than a closed socket does.
    await expect(client.registered()).rejects.toThrow(
      /refused the connection 2 time.*this token is no good/,
    );
    expect(client.status).toBe("closed");
    await client.close();
  });

  test("reconnects and registers again after the api drops the socket", async () => {
    const api = fakeApi({ heartbeatMs: 1_000 });
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      reconnect: { minMs: 10, maxMs: 20 },
    });
    await client.registered();
    expect(api.registrations.length).toBe(1);
    api.socket().close(1012, "api restarting");
    await api.waitFor(() => api.registrations.length >= 2, 5_000);
    await api.waitFor(() => client.status === "online", 5_000);
    await client.close();
  });

  test("an answer goes back on the connection its request came on, or nowhere", async () => {
    const api = fakeApi({ heartbeatMs: 1_000 });
    let answer: (said: string) => void = () => {};
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      reconnect: { minMs: 10, maxMs: 20 },
      portsIntervalMs: 0,
      handlers: { exec: () => new Promise((resolve) => (answer = resolve)) },
    });
    try {
      await client.registered();
      const params = { workspace_id: WS, user_id: OWNER, command: "make", timeout: 5_000 };
      void api.request("exec", params);
      await Bun.sleep(50);
      api.socket().close(1012, "api restarting");
      await api.waitFor(() => api.registrations.length >= 2 && client.status === "online");
      answer("too late");
      // One after it, so that what was not sent has had its turn.
      expect((await api.request("nope", params)).error?.code).toBe(-32601);
      expect(api.responses.map((one) => one.result)).toEqual([undefined]);
    } finally {
      await client.close();
    }
  });

  test("what an engine says that no message can hold is left out, and the round goes on", async () => {
    const api = fakeApi({ heartbeatMs: 3_600_000 });
    const root = mkdtempSync(join(tmpdir(), "perch-large-"));
    const fixture = join(import.meta.dir, "fixtures", "acp-agent.ts");
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      portsIntervalMs: 0,
      reconnect: false,
      handlerOptions: {
        projects: { root },
        sessions: {
          agents: { fake: { name: "Fake", command: process.execPath, args: [fixture] } },
          defaultAgent: "fake",
        },
      },
    });
    type Said = { type: string; id?: string; delta?: string; output?: string; diff?: unknown };
    const said = () =>
      api.notifications
        .filter((one) => one.method === "session.event")
        .map((one) => (one.params as { event: Said }).event);
    try {
      await client.registered();
      const project = "0190f2d0-0000-7000-8000-0000000000dd";
      const session_id = "0190f2d0-0000-7000-8000-0000000000ee";
      const asked = { workspace_id: WS, user_id: OWNER, session_id };
      mkdirSync(join(root, WS, project), { recursive: true });
      const model = { provider: "engine", modelId: "default" };
      const created = { ...asked, project, engine: "acp", model, mode: "build" };
      expect((await api.request("session.create", created)).error).toBeUndefined();
      await api.request("session.send", { ...asked, turn: { text: "Write a very large file" } });
      await api.waitFor(() => said().some((one) => one.type === "done"), 15_000);
      const result = said().find((one) => one.type === "tool_result");
      expect(result).toMatchObject({ id: "call_large" });
      expect(result?.output).toMatch(/^\(16(\.\d)? MB, too large to be shown here\)$/);
      expect(result?.diff).toBeUndefined();
      expect(said()).toContainEqual({ type: "text", delta: "Written." });
      // It has its number like the others, by which the api knows it is of this round (ADR-0213).
      const numbers = api.notifications
        .filter((one) => one.method === "session.event")
        .map((one) => (one.params as { n?: number }).n);
      expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    } finally {
      await client.close();
      removeTree(root);
    }
  }, 30_000);

  test("an api that is down for longer than the refusal limit is waited for, not given up on", async () => {
    const api = fakeApi();
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      portsIntervalMs: 0,
      reconnect: { minMs: 5, maxMs: 10, maxRefusals: 2 },
    });
    await client.registered();
    const port = api.server.port;
    api.stop();
    await Bun.sleep(300); // dozens of failed tries at 5–10 ms
    expect(client.status).toBe("reconnecting");
    const back = fakeApi({ port });
    await back.waitFor(() => client.status === "online");
    expect(back.registrations.length).toBe(1);
    await client.close();
  });

  test("a token revoked after registering still ends the client", async () => {
    const api = fakeApi();
    const lines: string[] = [];
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      portsIntervalMs: 0,
      reconnect: { minMs: 5, maxMs: 10, maxRefusals: 2 },
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    await client.registered();
    const port = api.server.port;
    api.stop();
    const back = fakeApi({ port, refuse: true });
    await back.waitFor(() => client.status === "closed");
    expect(back.registrations.length).toBe(0);
    expect(lines).toContain("error giving up");
  });

  test("a socket dropped before the registration is answered is retried", async () => {
    const api = fakeApi({ dropRegistrations: 1 });
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      portsIntervalMs: 0,
      reconnect: { minMs: 5, maxMs: 10 },
    });
    await client.registered();
    expect(client.status).toBe("online");
    expect(api.registrations.length).toBe(2);
    await client.close();
  });

  test("a machine whose clock is ahead of the api's still answers, and holds a token to its minute (ADR-0205)", async () => {
    // The api is 90 s behind this machine: by this one's clock every token has ended when it comes.
    const api = fakeApi({ clockOffMs: -90_000 });
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      kind: "local",
      portsIntervalMs: 0,
      reconnect: false,
      handlers: { "ports.list": async () => ({ ports: [] }) },
    });
    const registered = await client.registered();
    const asked = { workspace_id: WS, user_id: OWNER };
    expect((await api.request("ports.list", asked)).result).toEqual({ ports: [] });
    // One that really is older than its minute, by the api's clock, is still refused, and says why.
    const old = await mintCap(registered.cap_secret, {
      ws: WS,
      user: OWNER,
      method: "ports.list",
      exp: Date.now() - 90_000 - 1_000,
    });
    const refused = await api.request("ports.list", asked, old);
    expect(refused.error).toMatchObject({ code: -32001, data: { reason: "expired" } });
    expect(refused.error?.message).toContain("expired");
    await client.close();
  });

  test("a runner whose token another machine is using stops, and says so, instead of pushing it off (ADR-0205)", async () => {
    const api = fakeApi({ heartbeatMs: 1_000 });
    const lines: string[] = [];
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      portsIntervalMs: 0,
      reconnect: { minMs: 5, maxMs: 10 },
      log: (level, message, fields) => lines.push(`${level} ${message} ${JSON.stringify(fields)}`),
    });
    await client.registered();
    api.socket().close(RUNNER_REPLACED_CLOSE, 'another machine connected with this token ("Desk")');
    await api.waitFor(() => client.status === "closed");
    await Bun.sleep(200);
    expect(api.registrations.length).toBe(1);
    expect(lines.filter((line) => line.startsWith("error giving up")).join()).toContain("Desk");
  });

  test("a heartbeat says what is going on, and one goes out as soon as something starts (ADR-0205)", async () => {
    // A beat an hour: whatever arrives within the test was sent because of what happened.
    const api = fakeApi({ heartbeatMs: 3_600_000 });
    const root = mkdtempSync(join(tmpdir(), "perch-activity-"));
    const client = connectRunner({
      apiUrl: api.url,
      token: "prt_ok",
      kind: "hosted",
      portsIntervalMs: 0,
      reconnect: false,
      handlerOptions: {
        projects: { root },
        pty: { tmux: false, ...(win ? {} : { shell: "/bin/sh" }) },
      },
    });
    type Beat = {
      sessions: string[];
      activity: { terminals: number; servers: number; calls: number };
    };
    const beats = () =>
      api.notifications
        .filter((one) => one.method === "runner.heartbeat")
        .map((one) => one.params as Beat);
    try {
      await client.registered();
      await api.waitFor(() => beats().length === 1);
      expect(beats()[0]).toMatchObject({
        sessions: [],
        activity: { terminals: 0, servers: 0, calls: 0 },
      });
      const asked = { workspace_id: WS, user_id: OWNER };
      const slow = api.request("exec", {
        ...asked,
        command: "sleep 0.3",
        cwd: ".",
        timeout: 5_000,
      });
      await api.waitFor(() => beats().length === 2);
      expect(beats()[1]?.activity.calls).toBe(1);
      await slow;

      // A dev server and a terminal are held for as long as they are there, call or no call.
      const project = "0190f2d0-0000-7000-8000-0000000000dd";
      mkdirSync(join(root, WS, project), { recursive: true });
      const opened = await api.request("pty.open", {
        ...asked,
        cols: 80,
        rows: 24,
        cwd: join(WS, project),
        user: OWNER,
      });
      expect(opened.error).toBeUndefined();
      await api.request("preview.start", {
        ...asked,
        project,
        command: win ? "ping -n 60 127.0.0.1" : "sleep 60",
      });
      client.heartbeat();
      await api.waitFor(() => (beats().at(-1)?.activity.servers ?? 0) > 0);
      expect(beats().at(-1)?.activity).toEqual({ terminals: 1, servers: 1, calls: 0 });

      await api.request("preview.stop", { ...asked, project });
      await api.request("pty.close", {
        ...asked,
        pty_id: (opened.result as { pty_id: string }).pty_id,
      });
      client.heartbeat();
      await api.waitFor(() => beats().at(-1)?.activity.terminals === 0);
      expect(beats().at(-1)?.activity).toEqual({ terminals: 0, servers: 0, calls: 0 });
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
