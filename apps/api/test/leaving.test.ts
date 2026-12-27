import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import type { BusEvent } from "@perch/events";
import { and, eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { addItem } from "../src/repos/inbox.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { decryptPush, subscribeAsBrowser, type UserAgent } from "./fixtures/push.ts";

/**
 * What a membership gave ends when it does (ADR-0199): the places somebody had in the workspace's
 * channels go with them, so nothing said there afterwards reaches their inbox or their phone, and
 * an invite back is a fresh start rather than the old key to every private room.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let pushService: ReturnType<typeof Bun.serve> | null = null;
let ua: UserAgent;
const pushed: { path: string; body: Uint8Array }[] = [];
const events: BusEvent[] = [];

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call<T = unknown>(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

type Person = { cookie: string; id: string; handle: string; email: string };

async function signUp(name: string): Promise<Person> {
  const email = `${name.toLowerCase()}-leaving@perch.test`;
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = await call<{ id: string; handle: string }>("/api/me", cookie);
  return { cookie, id: me.body.id, handle: me.body.handle, email };
}

type Item = { id: string; body: string; workspace_id: string };

describe("leaving a workspace (ADR-0199)", () => {
  let ada: Person;
  let bo: Person;
  let ws = "";
  const rooms: Record<string, string> = {};

  const join = async (workspace: string, by: Person, person: Person) => {
    const made = await call<{ accept_url: string }>(
      `/api/workspaces/${workspace}/invites`,
      by.cookie,
      { method: "POST", json: { email: person.email } },
    );
    const token = made.body.accept_url.split("/invite/")[1] ?? "";
    const path = `/api/invites/${token}/accept`;
    expect((await call(path, person.cookie, { method: "POST" })).status).toBe(200);
  };
  const say = async (room: string, text: string) => {
    const said = await call<{ id: string }>(
      `/api/workspaces/${ws}/channels/${rooms[room]}/messages`,
      ada.cookie,
      { method: "POST", json: { text } },
    );
    expect(said.status).toBe(201);
  };
  const inbox = async (person: Person, query = "") =>
    (
      await call<{ items: Item[]; open: number; total: number }>(
        `/api/inbox${query}`,
        person.cookie,
      )
    ).body;
  const notes = async () =>
    Promise.all(
      pushed.map(async (one) => JSON.parse(await decryptPush(one.body, ua)) as { body: string }),
    );

  beforeAll(async () => {
    pushService = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const body = new Uint8Array(await request.arrayBuffer());
        pushed.push({ path: new URL(request.url).pathname, body });
        return new Response(null, { status: 201 });
      },
    });
    booted = await bootTestApp();
    booted.bus.subscribe("*", (event) => void events.push(event));
    running = serve(booted, { port: 0, hostname: "127.0.0.1" });
    base = running.url;
    ua = await subscribeAsBrowser();
    ada = await signUp("Ada");
    bo = await signUp("Bo");
    ws = (
      await call<{ id: string }>("/api/workspaces", ada.cookie, {
        method: "POST",
        json: { name: "Leaving" },
      })
    ).body.id;
    await join(ws, ada, bo);
    for (const [name, type, members] of [
      ["general", "public", [bo.id]],
      ["payroll", "private", [bo.id]],
      ["empty", "private", []],
    ] as const) {
      const made = await call<{ id: string }>(`/api/workspaces/${ws}/channels`, ada.cookie, {
        method: "POST",
        json: { name, type, members },
      });
      expect(made.status).toBe(201);
      rooms[name] = made.body.id;
    }
    const endpoint = `${pushService.url.href}push/bo`;
    const subscribed = await call("/api/me/push-subscriptions", bo.cookie, {
      method: "POST",
      json: { endpoint, keys: ua.subscription },
    });
    expect(subscribed.status).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await running.stop();
    pushService?.stop(true);
  });

  test("their places in every channel go, and the people still there are told", async () => {
    await say("payroll", `<@${bo.handle}> while you are here`);
    const until = Date.now() + 10_000;
    while (pushed.length < 1 && Date.now() < until) await Bun.sleep(20);
    expect((await inbox(bo)).items.map((item) => item.body)).toEqual([
      `@${bo.handle} while you are here`,
    ]);

    events.length = 0;
    const gone = await call(`/api/workspaces/${ws}/members/${bo.id}`, ada.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);

    for (const name of ["general", "payroll"]) {
      const listed = await call<{ members: { member_id: string }[] }>(
        `/api/workspaces/${ws}/channels/${rooms[name]}/members`,
        ada.cookie,
      );
      expect(listed.body.members.map((one) => one.member_id)).toEqual([ada.id]);
    }
    const told = events
      .filter((event) => event.type === "channel.updated")
      .map((event) => event.payload as { channelId: string; changes?: string[] });
    expect(told.map((one) => one.channelId).sort()).toEqual(
      [rooms.general ?? "", rooms.payroll ?? ""].sort(),
    );
    expect(told.every((one) => one.changes?.join() === "members")).toBe(true);
  }, 60_000);

  test("nothing said afterwards reaches their inbox or their phone, and the old lines are not listed", async () => {
    // What is kept is not deleted, only not theirs to read from outside.
    const kept = await booted.db.db
      .select()
      .from(schema.inboxItems)
      .where(and(eq(schema.inboxItems.userId, bo.id), eq(schema.inboxItems.workspaceId, ws)));
    expect(kept).toHaveLength(1);
    expect(await inbox(bo, "?status=all")).toEqual({ items: [], open: 0, total: 0 });
    const old = `/api/inbox/${kept[0]?.id}`;
    expect((await call(`${old}/resolve`, bo.cookie, { method: "POST" })).status).toBe(404);
    expect((await call(`${old}/snooze`, bo.cookie, { method: "POST", json: {} })).status).toBe(404);

    // Even with a place in the room left behind somehow, the workspace is what is asked about.
    await booted.db.db
      .insert(schema.channelMembers)
      .values({ channelId: rooms.payroll ?? "", memberType: "user", memberId: bo.id });
    events.length = 0;
    const before = pushed.length;
    await say("payroll", `<@${bo.handle}> left; here are the numbers`);
    await Bun.sleep(300);
    expect(events.filter((event) => event.type === "inbox.item_created")).toEqual([]);
    expect(pushed).toHaveLength(before);
    expect(JSON.stringify(await notes())).not.toContain("the numbers");
    // Another workspace's items are still theirs.
    const own = (
      await call<{ id: string }>("/api/workspaces", bo.cookie, {
        method: "POST",
        json: { name: "Bo's own" },
      })
    ).body.id;
    await addItem(booted.db.db, {
      workspaceId: own,
      userId: bo.id,
      kind: "mention",
      refType: "message",
      refId: "elsewhere",
      payload: { title: "elsewhere", body: "still mine" },
    });
    expect((await inbox(bo)).items.map((item) => item.body)).toEqual(["still mine"]);
  }, 60_000);

  test("an invite back opens the workspace, not the private rooms they used to be in", async () => {
    // The place the test above left behind is still there, as a race might leave one.
    await join(ws, ada, bo);
    const read = (name: string) =>
      call(`/api/workspaces/${ws}/channels/${rooms[name]}/messages`, bo.cookie);
    expect((await read("payroll")).status).toBe(404);
    expect((await read("empty")).status).toBe(404);
    expect((await read("general")).status).toBe(200);
    const added = await call(
      `/api/workspaces/${ws}/channels/${rooms.payroll}/members`,
      ada.cookie,
      { method: "POST", json: { user_id: bo.id } },
    );
    expect(added.status).toBeLessThan(300);
    expect((await read("payroll")).status).toBe(200);
  }, 60_000);
});
