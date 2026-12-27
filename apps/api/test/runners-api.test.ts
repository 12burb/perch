import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BusEvent } from "@perch/events";
import { connectRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { deleteRunner, findRunnerById, insertRunner } from "../src/repos/runners.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { authenticateRunnerToken, connectOwnRunner } from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.3 (spec §3.2): a member connects a machine of their own (a local runner and its token, shown
 * once), the Environments list shows it offline then online with live registry facts, a runner's
 * owner or a workspace admin removes it, and a plain member cannot remove someone else's.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
const events: BusEvent[] = [];

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

async function call(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

type RunnerRow = {
  id: string;
  kind: string;
  name: string;
  status: string;
  owner_user_id: string | null;
  connected: boolean;
  sessions: number;
  ports: { port: number; pid?: number }[];
  platform: string | null;
};

beforeAll(async () => {
  booted = await bootTestApp({}, { runnerChannel: { heartbeatMs: 100 } });
  booted.bus.subscribe("*", (event) => {
    if (event.type.startsWith("runner.")) events.push(event);
  });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
});

describe("runners api (task 1.3)", () => {
  test("connect a machine, see it online, and remove it", async () => {
    const owner = await signUp("Olive", "olive@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Nest" },
    })) as { status: number; body: { id: string } };
    expect(created.status).toBe(201);
    const ws = created.body.id;

    const empty = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      status: number;
      body: { runners: RunnerRow[] };
    };
    expect(empty.status).toBe(200);
    expect(empty.body.runners).toEqual([]);

    const connect = (await call(`/api/workspaces/${ws}/runners/connect`, owner.cookie, {
      method: "POST",
      json: { name: "Olive's laptop" },
    })) as { status: number; body: { runner: RunnerRow; token: string; command: string } };
    expect(connect.status).toBe(201);
    expect(connect.body.token).toMatch(/^prt_/);
    expect(connect.body.command).toBe(
      `perch runner connect ${booted.env.publicUrl} --token ${connect.body.token} --name "Olive's laptop"`,
    );
    expect(connect.body.runner).toMatchObject({
      kind: "local",
      name: "Olive's laptop",
      status: "offline",
      owner_user_id: owner.id,
      connected: false,
    });

    // The machine connects; the list shows it online with the registry's facts, live.
    const client = connectRunner({
      apiUrl: base,
      token: connect.body.token,
      name: "Olive's laptop",
      kind: "local",
      reconnect: false,
    });
    const registered = await client.registered();
    expect(registered.owner_user_id).toBe(owner.id);
    const online = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      status: number;
      body: { runners: RunnerRow[] };
    };
    expect(online.body.runners[0]).toMatchObject({
      id: connect.body.runner.id,
      status: "online",
      connected: true,
      platform: process.platform,
    });
    expect(events.map((e) => e.type)).toEqual([
      "runner.token_created",
      "runner.registered",
      "runner.online",
    ]);

    // Another member cannot remove it; an admin (the workspace owner) and its owner can.
    const other = await signUp("Pat", "pat@perch.test");
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "pat@perch.test", role: "member" },
    })) as { status: number; body: { accept_url: string } };
    expect(invite.status).toBe(201);
    const inviteToken = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${inviteToken}/accept`, other.cookie, { method: "POST" })).status,
    ).toBe(200);
    const forbidden = await call(
      `/api/workspaces/${ws}/runners/${connect.body.runner.id}`,
      other.cookie,
      { method: "DELETE" },
    );
    expect(forbidden.status).toBe(403);

    // Pat connects a machine of their own and removes it as its owner.
    const pats = (await call(`/api/workspaces/${ws}/runners/connect`, other.cookie, {
      method: "POST",
      json: { name: "Pat's box", kind: "remote" },
    })) as { status: number; body: { runner: RunnerRow } };
    expect(pats.body.runner.kind).toBe("remote");
    expect(pats.body.runner.owner_user_id).toBe(other.id);
    expect(
      (
        await call(`/api/workspaces/${ws}/runners/${pats.body.runner.id}`, other.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);

    // The workspace owner removes Olive's connected laptop: the socket is closed too.
    expect(
      (
        await call(`/api/workspaces/${ws}/runners/${connect.body.runner.id}`, owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    const started = Date.now();
    while (client.status !== "closed" && Date.now() - started < 5_000) await Bun.sleep(20);
    expect(client.status).toBe("closed");
    expect(events.filter((e) => e.type === "runner.removed").map((e) => e.payload)).toEqual([
      { workspaceId: ws, runnerId: pats.body.runner.id },
      { workspaceId: ws, runnerId: connect.body.runner.id },
    ]);
    const after = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      status: number;
      body: { runners: RunnerRow[] };
    };
    expect(after.body.runners).toEqual([]);
    expect(
      (
        await call(`/api/workspaces/${ws}/runners/${connect.body.runner.id}`, owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
    await client.close();
  });

  test("a member's own machines leave the workspace with them (ADR-0199)", async () => {
    const owner = await signUp("Una", "una-leavers@perch.test");
    const bo = await signUp("Bo", "bo-leavers@perch.test");
    const made = async (name: string, by: { cookie: string }) =>
      (
        (await call("/api/workspaces", by.cookie, { method: "POST", json: { name } })) as {
          body: { id: string };
        }
      ).body.id;
    const ws = await made("Leavers", owner);
    const own = await made("Bo's own", bo);
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "bo-leavers@perch.test", role: "member" },
    })) as { body: { accept_url: string } };
    const inviteToken = invite.body.accept_url.split("/invite/")[1] ?? "";
    await call(`/api/invites/${inviteToken}/accept`, bo.cookie, { method: "POST" });

    const machine = async (workspace: string, by: { cookie: string }, name: string) => {
      const { body } = (await call(`/api/workspaces/${workspace}/runners/connect`, by.cookie, {
        method: "POST",
        json: { name },
      })) as { body: { runner: RunnerRow; token: string } };
      return { id: body.runner.id, token: body.token };
    };
    const online = async (token: string, name: string) => {
      const client = connectRunner({
        apiUrl: base,
        token,
        name,
        kind: "local",
        reconnect: { minMs: 10, maxMs: 20, maxRefusals: 2 },
      });
      await client.registered();
      return client;
    };
    const laptop = await machine(ws, bo, "Bo's laptop");
    const spare = await machine(ws, bo, "Bo's spare");
    const waiting = await machine(ws, bo, "Bo's other");
    const home = await machine(own, bo, "Bo's at home");
    const unas = await machine(ws, owner, "Una's laptop");
    const clients = [
      await online(laptop.token, "Bo's laptop"),
      await online(home.token, "Bo's at home"),
      await online(unas.token, "Una's laptop"),
    ];
    // One that has shown its token and not said who it is yet, as a removal might find it.
    const half = new WebSocket(`${base.replace("http", "ws")}/api/runner`, {
      headers: { authorization: `Bearer ${waiting.token}` },
    } as never);
    await new Promise<void>((resolve) => half.addEventListener("open", () => resolve()));
    const cut = new Promise<number>((resolve) =>
      half.addEventListener("close", (event) => resolve(event.code)),
    );
    const mayConnect = async (token: string) =>
      (await fetch(`${base}/api/runner`, { headers: { authorization: `Bearer ${token}` } })).status;

    expect(
      (await call(`/api/workspaces/${ws}/members/${bo.id}`, owner.cookie, { method: "DELETE" }))
        .status,
    ).toBe(204);

    expect(booted.runners.get(laptop.id)).toBeUndefined();
    expect(await cut).toBe(1008);
    expect(booted.runners.forWorkspace(ws).map((one) => one.link.id)).toEqual([unas.id]);
    const listed = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      body: { runners: RunnerRow[] };
    };
    expect(listed.body.runners.map((one) => one.name)).toEqual(["Una's laptop"]);
    for (const { token } of [laptop, spare, waiting]) expect(await mayConnect(token)).toBe(403);
    // It asks again, is refused, and gives up; it does not sit there reconnecting.
    const deadline = Date.now() + 5_000;
    while (clients[0]?.status !== "closed" && Date.now() < deadline) await Bun.sleep(20);
    expect(clients[0]?.status).toBe("closed");
    expect(booted.runners.get(laptop.id)).toBeUndefined();
    // The machines they have somewhere else, and other people's here, are nobody's business.
    expect(booted.runners.get(home.id)).toBeDefined();
    expect(clients[1]?.status).toBe("online");
    for (const client of clients) await client.close();
  }, 30_000);

  test("a machine whose owner is not in its workspace may not connect, whatever its row says", async () => {
    const owner = await signUp("Una", "una-row@perch.test");
    const stranger = await signUp("Bo", "bo-row@perch.test");
    const ws = (
      (await call("/api/workspaces", owner.cookie, { method: "POST", json: { name: "Rows" } })) as {
        body: { id: string };
      }
    ).body.id;
    const token = async (ownerUserId: string) =>
      (await connectOwnRunner(booted.db.db, { workspaceId: ws, ownerUserId, name: "a machine" }))
        .token;
    const mine = await token(owner.id);
    expect(await authenticateRunnerToken(booted.db.db, mine)).not.toBeNull();
    expect(await authenticateRunnerToken(booted.db.db, await token(stranger.id))).toBeNull();

    // And one that got as far as the door before the row went is turned away when it registers.
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/runner`, {
      headers: { authorization: `Bearer ${mine}` },
    } as never);
    await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    const row = await authenticateRunnerToken(booted.db.db, mine);
    await deleteRunner(booted.db.db, row?.id ?? "");
    const params = { name: "a machine", kind: "local", capabilities: {}, versions: {} };
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: "1", method: "runner.register", params }));
    expect(await closed).toBe(1008);
    expect(booted.runners.get(row?.id ?? "")).toBeUndefined();
  }, 30_000);

  test("the shared runner is no workspace's to remove, not even its owner's (ADR-0172)", async () => {
    const owner = await signUp("Shared Owner", `shared-owner-${Date.now()}@example.test`);
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Shared runner test" },
    })) as { body: { id: string } };
    const ws = created.body.id;
    const shared = await insertRunner(booted.db.db, {
      workspaceId: null,
      kind: "hosted",
      name: "shared",
    });
    const listed = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      body: { runners: { id: string }[] };
    };
    expect(listed.body.runners.map((one) => one.id)).toContain(shared.id);
    const removed = await call(`/api/workspaces/${ws}/runners/${shared.id}`, owner.cookie, {
      method: "DELETE",
    });
    expect(removed.status).toBe(404);
    expect(await findRunnerById(booted.db.db, shared.id)).not.toBeNull();
  });
});
