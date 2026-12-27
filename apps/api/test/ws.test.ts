import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { Writable } from "node:stream";
import { personalTopic } from "@perch/bus";
import { schema } from "@perch/db";
import { eq, like } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { createLogger } from "../src/logging.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { PresenceRegistry } from "../src/ws/presence.ts";

/**
 * Task 0.10 (spec §7.2) against a real Bun.serve: subscribe with authorization, presence between two
 * connections of different users, resume with seq replaying missed events, typing, and rejections.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
/** What the api had to say for itself, warnings and worse. */
const logged: string[] = [];

type Envelope = {
  type: string;
  topic: string;
  seq: number;
  ts: string;
  payload: Record<string, unknown>;
};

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

async function rest<T>(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown } = {},
): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return (await res.json()) as T;
}

class Client {
  readonly received: Envelope[] = [];
  private waiters: Array<{ match: (e: Envelope) => boolean; resolve: (e: Envelope) => void }> = [];
  constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const envelope = JSON.parse(String(event.data)) as Envelope;
      this.received.push(envelope);
      const index = this.waiters.findIndex((w) => w.match(envelope));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        waiter?.resolve(envelope);
      }
    });
  }
  static async connect(cookie: string): Promise<Client> {
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws`, { headers: { cookie } });
    const client = new Client(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("ws failed to open")));
    });
    return client;
  }
  send(op: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(op));
  }
  next(match: (e: Envelope) => boolean, timeoutMs = 5000): Promise<Envelope> {
    const already = this.received.find(match);
    if (already) {
      this.received.splice(this.received.indexOf(already), 1);
      return Promise.resolve(already);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const seen = this.received.map((e) => `${e.type}@${e.topic}`).join(", ") || "(none)";
        reject(new Error(`timed out waiting for envelope; received so far: ${seen}`));
      }, timeoutMs);
      this.waiters.push({
        match,
        resolve: (e) => {
          clearTimeout(timer);
          this.received.splice(this.received.indexOf(e), 1);
          resolve(e);
        },
      });
    });
  }
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.socket.addEventListener("close", () => resolve());
      this.socket.close();
    });
  }
}

beforeAll(async () => {
  const destination = new Writable({
    write(chunk, _encoding, done) {
      logged.push(String(chunk));
      done();
    },
  });
  booted = await bootTestApp({}, { log: createLogger({ level: "warn", destination }) });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
}, 30_000);

describe("/api/ws (task 0.10)", () => {
  let dawn: { cookie: string; id: string };
  let julius: { cookie: string; id: string };
  let paige: { cookie: string; id: string };
  let nest = "";

  test("setup: a workspace with two members and an outsider", async () => {
    dawn = await signUp("Dawn", "dawn@example.test");
    julius = await signUp("Julius", "julius@example.test");
    paige = await signUp("Paige", "paige@example.test");
    nest = (
      await rest<{ id: string }>("/api/workspaces", dawn.cookie, {
        method: "POST",
        json: { name: "Nest" },
      })
    ).id;
    const invite = await rest<{ accept_url: string }>(
      `/api/workspaces/${nest}/invites`,
      dawn.cookie,
      {
        method: "POST",
        json: { email: "julius@example.test" },
      },
    );
    const token = invite.accept_url.split("/invite/")[1] ?? "";
    await rest(`/api/invites/${token}/accept`, julius.cookie, { method: "POST" });
  });

  test("an unauthenticated upgrade is refused with the §7.8 forbidden body", async () => {
    const res = await fetch(`${base}/api/ws`, {
      headers: { upgrade: "websocket", connection: "upgrade" },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("forbidden");
  });

  test("hello, subscribe with authorization, presence between two users, presence snapshot for a late joiner", async () => {
    const a = await Client.connect(dawn.cookie);
    const hello = await a.next((e) => e.type === "hello");
    expect(hello.payload.userId).toBe(dawn.id);
    expect(hello.payload.replayBuffer).toBe(1000);

    // A malformed topic fails the whole op (schema validation); an outsider's topic is hidden as
    // not_found; another user's inbox is forbidden; the own inbox is fine.
    a.send({ op: "subscribe", topics: ["nope"] });
    const malformed = await a.next((e) => e.type === "error");
    expect(malformed.payload).toMatchObject({ code: "validation", op: "subscribe" });
    a.send({ op: "subscribe", topics: [`ws:${nest}`, `inbox:${dawn.id}`, `inbox:${julius.id}`] });
    const subscribed = await a.next((e) => e.type === "subscribed" && e.topic === `ws:${nest}`);
    expect(subscribed.seq).toBeGreaterThan(0); // member.added events already happened on this topic
    const snapshot = await a.next((e) => e.type === "presence_snapshot");
    expect(snapshot.payload).toEqual({ workspaceId: nest, users: [] });
    await a.next((e) => e.type === "subscribed" && e.topic === `inbox:${dawn.id}`);
    const foreignInbox = await a.next(
      (e) => e.type === "error" && e.topic === `inbox:${julius.id}`,
    );
    expect(foreignInbox.payload.code).toBe("forbidden");

    const outsider = await Client.connect(paige.cookie);
    await outsider.next((e) => e.type === "hello");
    outsider.send({ op: "subscribe", topics: [`ws:${nest}`] });
    expect((await outsider.next((e) => e.type === "error")).payload.code).toBe("not_found");
    await outsider.close();

    a.send({ op: "presence", status: "online" });
    const b = await Client.connect(julius.cookie);
    await b.next((e) => e.type === "hello");
    b.send({ op: "subscribe", topics: [`ws:${nest}`] });
    const late = await b.next((e) => e.type === "presence_snapshot");
    expect(late.payload.users).toEqual([{ userId: dawn.id, status: "online" }]);
    b.send({ op: "presence", status: "online" });
    const seenByA = await a.next(
      (e) => e.type === "presence.changed" && e.payload.userId === julius.id,
    );
    expect(seenByA.payload).toEqual({ workspaceId: nest, userId: julius.id, status: "online" });
    expect(seenByA.topic).toBe(`ws:${nest}`);

    // A second tab for Julius: no duplicate "online"; closing one tab keeps him online; closing both → offline.
    const b2 = await Client.connect(julius.cookie);
    await b2.next((e) => e.type === "hello");
    b2.send({ op: "subscribe", topics: [`ws:${nest}`] });
    await b2.next((e) => e.type === "presence_snapshot");
    b2.send({ op: "presence", status: "online" });
    b2.send({ op: "ping", ts: 1 });
    await b2.next((e) => e.type === "pong");
    await b2.close();
    a.send({ op: "ping", ts: 2 });
    await a.next((e) => e.type === "pong" && e.payload.ts === 2);
    expect(
      a.received.filter((e) => e.type === "presence.changed" && e.payload.userId === julius.id),
    ).toHaveLength(0);
    await b.close();
    const offline = await a.next(
      (e) => e.type === "presence.changed" && e.payload.userId === julius.id,
    );
    expect(offline.payload.status).toBe("offline");
    await a.close();
  }, 20_000);

  test("reconnect replays: resume {topic, after_seq} delivers the missed events in order, and a gap asks for a resync", async () => {
    const a = await Client.connect(dawn.cookie);
    await a.next((e) => e.type === "hello");
    a.send({ op: "subscribe", topics: [`ws:${nest}`] });
    const sub = await a.next((e) => e.type === "subscribed" && e.topic === `ws:${nest}`);
    const lastSeen = sub.seq;
    await a.close(); // the "tab" goes away

    for (const name of ["Nest 1", "Nest 2", "Nest 3"]) {
      await rest(`/api/workspaces/${nest}`, dawn.cookie, { method: "PATCH", json: { name } });
    }

    const again = await Client.connect(dawn.cookie);
    await again.next((e) => e.type === "hello");
    again.send({ op: "subscribe", topics: [`ws:${nest}`] });
    await again.next((e) => e.type === "subscribed" && e.topic === `ws:${nest}`);
    again.send({ op: "resume", topic: `ws:${nest}`, after_seq: lastSeen });
    // Every event on the topic since lastSeen comes back in order: the three updates and the
    // audit.logged rows the audit subscriber published for them (spec §7.7), then the confirmation.
    const done = await again.next((e) => e.type === "subscribed" && e.payload.resumed === true);
    // Control envelopes (hello, subscribed, presence_snapshot) carry no dot; events do.
    const replayed = again.received.filter((e) => e.seq > lastSeen && e.type.includes("."));
    // What the workspace hears and what only she does are one count to her (ADR-0220).
    const hers = [`ws:${nest}`, personalTopic(nest, dawn.id)];
    const latest = booted.bus.seq(hers);
    expect(replayed.map((e) => e.seq)).toEqual(
      Array.from({ length: latest - lastSeen }, (_, i) => lastSeen + 1 + i),
    );
    expect(replayed.filter((e) => e.type === "workspace.updated")).toHaveLength(3);
    expect(replayed.filter((e) => e.type === "audit.logged")).toHaveLength(3);
    expect(done.payload.replayed).toBe(latest - lastSeen);
    expect(done.seq).toBe(latest);

    // Resuming before subscribing is an error; a seq older than the buffer is a resync.
    again.send({ op: "resume", topic: `ws:${Bun.randomUUIDv7()}`, after_seq: 0 });
    expect((await again.next((e) => e.type === "error")).payload.op).toBe("resume");
    for (let i = 0; i < 1005; i++) {
      await booted.bus.publish("workspace.updated", { workspaceId: nest, changes: ["settings"] });
    }
    again.send({ op: "resume", topic: `ws:${nest}`, after_seq: lastSeen });
    const resync = await again.next((e) => e.type === "resync");
    expect(resync.payload.latest).toBe(booted.bus.seq(hers));
    expect(resync.payload.oldest).toBeGreaterThan(lastSeen + 1);
    await again.close();
  }, 30_000);

  test("typing fans out on the channel topic to members only, rate limited per channel", async () => {
    const [channel] = await booted.db.db
      .insert(schema.channels)
      .values({ workspaceId: nest, type: "public", name: "general" })
      .returning();
    const [secret] = await booted.db.db
      .insert(schema.channels)
      .values({ workspaceId: nest, type: "private", name: "secret" })
      .returning();
    if (!channel || !secret) throw new Error("channel insert failed");
    await booted.db.db
      .insert(schema.channelMembers)
      .values({ channelId: secret.id, memberType: "user", memberId: dawn.id });

    const a = await Client.connect(dawn.cookie);
    const b = await Client.connect(julius.cookie);
    await a.next((e) => e.type === "hello");
    await b.next((e) => e.type === "hello");
    b.send({ op: "subscribe", topics: [`channel:${channel.id}`, `channel:${secret.id}`] });
    await b.next((e) => e.type === "subscribed" && e.topic === `channel:${channel.id}`);
    expect(
      (await b.next((e) => e.type === "error" && e.topic === `channel:${secret.id}`)).payload.code,
    ).toBe("not_found");

    a.send({ op: "typing", channelId: channel.id });
    a.send({ op: "typing", channelId: channel.id }); // within the interval: dropped
    const seen = await b.next((e) => e.type === "typing");
    expect(seen.topic).toBe(`channel:${channel.id}`);
    expect(seen.payload).toEqual({
      workspaceId: nest,
      channelId: channel.id,
      memberType: "user",
      memberId: dawn.id,
    });
    a.send({ op: "ping" });
    await a.next((e) => e.type === "pong");
    expect(b.received.filter((e) => e.type === "typing")).toHaveLength(0);

    // Julius is not in the private channel: typing there is refused.
    b.send({ op: "typing", channelId: secret.id });
    expect(
      (await b.next((e) => e.type === "error" && e.payload.op === "typing")).payload.code,
    ).toBe("not_found");
    await a.close();
    await b.close();
  });

  /** Bus events only: control envelopes carry no dot. */
  const eventsOn = (client: Client, topic: string) =>
    client.received.filter((e) => e.topic === topic && e.type.includes("."));

  test("a token's scopes and its workspace hold on the socket as they do over REST (ADR-0162)", async () => {
    const other = (
      await rest<{ id: string }>("/api/workspaces", dawn.cookie, {
        method: "POST",
        json: { name: "Other Nest" },
      })
    ).id;
    const mint = (scopes: string[]) =>
      rest<{ token: string }>("/api/me/tokens", dawn.cookie, {
        method: "POST",
        json: { name: "bound", scopes, workspace_id: nest },
      });
    const open = async (token: string) => {
      const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const client = new Client(socket);
      await client.next((e) => e.type === "hello");
      return client;
    };
    const reader = await open((await mint(["read"])).token);
    reader.send({
      op: "subscribe",
      topics: [`ws:${other}`, `inbox:${dawn.id}`, `ws:${nest}`],
    });
    await reader.next((e) => e.type === "subscribed" && e.topic === `ws:${nest}`);
    for (const topic of [`ws:${other}`, `inbox:${dawn.id}`]) {
      const refused = await reader.next((e) => e.type === "error" && e.topic === topic);
      expect(refused.payload.code).toBe("not_found");
    }
    await rest(`/api/workspaces/${other}`, dawn.cookie, { method: "PATCH", json: { name: "O" } });
    reader.send({ op: "ping", ts: 1 });
    await reader.next((e) => e.type === "pong");
    expect(eventsOn(reader, `ws:${other}`)).toEqual([]);
    await reader.close();

    // A token that was not given `read` reads nothing, its own workspace included.
    const narrow = await open((await mint(["chat:write"])).token);
    narrow.send({ op: "subscribe", topics: [`ws:${nest}`] });
    const refused = await narrow.next((e) => e.type === "error");
    expect(refused.payload.code).toBe("not_found");
    await narrow.close();
  }, 20_000);

  test("somebody removed from a workspace hears nothing more from it on an open socket", async () => {
    const b = await Client.connect(julius.cookie);
    await b.next((e) => e.type === "hello");
    b.send({ op: "subscribe", topics: [`ws:${nest}`, `inbox:${julius.id}`] });
    await b.next((e) => e.type === "subscribed" && e.topic === `inbox:${julius.id}`);
    const res = await fetch(`${base}/api/workspaces/${nest}/members/${julius.id}`, {
      method: "DELETE",
      headers: { cookie: dawn.cookie, origin: base },
    });
    expect(res.status).toBe(204);
    await b.next((e) => e.type === "unsubscribed" && e.topic === `ws:${nest}`);
    b.received.length = 0;
    await rest(`/api/workspaces/${nest}`, dawn.cookie, { method: "PATCH", json: { name: "N" } });
    b.send({ op: "ping", ts: 1 });
    await b.next((e) => e.type === "pong");
    expect(eventsOn(b, `ws:${nest}`)).toEqual([]);
    await b.close();
  }, 20_000);

  test("one topic asked for twice at once is one subscription", async () => {
    const a = await Client.connect(dawn.cookie);
    await a.next((e) => e.type === "hello");
    // A database that takes a moment, so the second ask arrives while the first is being answered.
    const busy = booted.db.db.transaction(async () => await Bun.sleep(200));
    a.send({ op: "subscribe", topics: [`ws:${nest}`] });
    a.send({ op: "subscribe", topics: [`ws:${nest}`] });
    await busy;
    await a.next((e) => e.type === "subscribed");
    await a.next((e) => e.type === "subscribed");
    await rest(`/api/workspaces/${nest}`, dawn.cookie, { method: "PATCH", json: { name: "M" } });
    a.send({ op: "ping", ts: 1 });
    await a.next((e) => e.type === "pong");
    expect(eventsOn(a, `ws:${nest}`).filter((e) => e.type === "workspace.updated")).toHaveLength(1);
    await a.close();
  }, 20_000);

  test("somebody taken out of a private channel stops hearing its topic, and the others do not", async () => {
    const [room] = await booted.db.db
      .insert(schema.channels)
      .values({ workspaceId: nest, type: "private", name: "quiet" })
      .returning();
    if (!room) throw new Error("channel insert failed");
    await booted.db.db
      .insert(schema.memberships)
      .values({ workspaceId: nest, userId: paige.id, role: "member" });
    for (const memberId of [dawn.id, paige.id]) {
      await booted.db.db
        .insert(schema.channelMembers)
        .values({ channelId: room.id, memberType: "user", memberId });
    }
    const [a, b] = [await Client.connect(dawn.cookie), await Client.connect(paige.cookie)];
    for (const one of [a, b]) {
      one.send({ op: "subscribe", topics: [`channel:${room.id}`] });
      await one.next((e) => e.type === "subscribed");
    }
    const out = await fetch(
      `${base}/api/workspaces/${nest}/channels/${room.id}/members/${paige.id}`,
      { method: "DELETE", headers: { cookie: dawn.cookie, origin: base } },
    );
    expect(out.status).toBe(204);
    await b.next((e) => e.type === "unsubscribed" && e.topic === `channel:${room.id}`);
    a.send({ op: "typing", channelId: room.id });
    await a.next((e) => e.type === "typing");
    b.send({ op: "ping", ts: 1 });
    await b.next((e) => e.type === "pong");
    expect(eventsOn(b, `channel:${room.id}`)).toEqual([]);
    await a.close();
    await b.close();
  }, 20_000);
});

describe("presence", () => {
  test("a person is away once every tab of theirs is, and online while one is not", () => {
    const presence = new PresenceRegistry();
    const said = (tab: string, status: "online" | "away") => presence.set("w", "cy", tab, status);
    expect(said("laptop", "online")).toEqual({ userId: "cy", status: "online" });
    expect(said("phone", "online")).toBeNull();
    expect(said("laptop", "away")).toBeNull();
    expect(said("phone", "away")).toEqual({ userId: "cy", status: "away" });
    expect(presence.snapshot("w")).toEqual([{ userId: "cy", status: "away" }]);
    expect(said("phone", "online")).toEqual({ userId: "cy", status: "online" });
    // The one that was looking closes: what is left of them is a tab nobody looks at.
    expect(presence.leave("w", "cy", "phone")).toEqual({ userId: "cy", status: "away" });
    expect(presence.leave("w", "cy", "laptop")).toEqual({ userId: "cy", status: "offline" });
    expect(presence.leave("w", "cy", "laptop")).toBeNull();
    expect(presence.snapshot("w")).toEqual([]);
  });
});

/** Who may read a thing decides who hears of it (ADR-0220). */
describe("what a socket hears of a workspace", () => {
  type Person = { cookie: string; id: string };
  let ada: Person;
  let bo: Person;
  let cy: Person;
  let ws = "";

  const call = (path: string, who: Person, method: string, json?: unknown) =>
    fetch(`${base}/api/workspaces/${ws}${path}`, {
      method,
      headers: { cookie: who.cookie, "content-type": "application/json", origin: base },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
  const made = async (path: string, who: Person, json: unknown) => {
    const res = await call(path, who, "POST", json);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as { id: string };
  };
  const listen = async (who: Person) => {
    const client = await Client.connect(who.cookie);
    client.send({ op: "subscribe", topics: [`ws:${ws}`] });
    const { seq } = await client.next((e) => e.type === "subscribed");
    return { client, seq };
  };
  /** Everything that was sent to a socket up to now. */
  const all = async (client: Client) => {
    client.send({ op: "ping" });
    await client.next((e) => e.type === "pong");
    return client.received.filter((e) => e.type.includes("."));
  };
  const types = (events: Envelope[]) =>
    events.map((e) => e.type).filter((type) => type !== "audit.logged");

  beforeAll(async () => {
    ada = await signUp("Ada", "ada-hears@example.test");
    bo = await signUp("Bo", "bo-hears@example.test");
    cy = await signUp("Cy", "cy-hears@example.test");
    ws = (
      await rest<{ id: string }>("/api/workspaces", ada.cookie, {
        method: "POST",
        json: { name: "Hears" },
      })
    ).id;
    await booted.db.db.insert(schema.memberships).values([
      { workspaceId: ws, userId: bo.id, role: "member" },
      { workspaceId: ws, userId: cy.id, role: "member" },
    ]);
  });

  test("a DM is heard by the two in it, on every device, and by nobody else", async () => {
    const [laptop, phone, bos, cys] = [
      await listen(ada),
      await listen(ada),
      await listen(bo),
      await listen(cy),
    ];
    const dm = await made("/channels", ada, { type: "dm", members: [bo.id] });
    const said = await made(`/channels/${dm.id}/messages`, ada, { text: "between us" });
    const react = await call(`/messages/${said.id}/reactions`, bo, "POST", { emoji: "🔥" });
    expect(react.ok).toBe(true);
    const read = await call(`/channels/${dm.id}/read`, bo, "POST", { message_id: said.id });
    expect(read.ok).toBe(true);
    const thread = `/channels/${dm.id}/messages`;
    await made(thread, bo, { text: "and here", thread_root_id: said.id });

    const both = ["channel.created", "message.created", "reaction.added", "message.created"];
    for (const { client, seq } of [laptop, phone]) {
      const heard = await all(client);
      expect(types(heard)).toEqual(both);
      // Which topic it came on is not the page's to know: what listened to the workspace still does.
      expect(new Set(heard.map((e) => e.topic))).toEqual(new Set([`ws:${ws}`]));
      expect(heard.map((e) => e.seq)).toEqual(heard.map((_, i) => seq + 1 + i));
    }
    // What he has read is told to his own devices alone.
    expect(types(await all(bos.client))).toEqual([
      ...both.slice(0, 3),
      "read_state.updated",
      "message.created",
    ]);
    expect(await all(cys.client)).toEqual([]);

    // Neither does the count say that there was something, nor does asking for what was missed.
    const topic = `ws:${ws}`;
    cys.client.send({ op: "resume", topic, after_seq: cys.seq });
    const nothing = await cys.client.next((e) => e.payload.resumed === true);
    expect(nothing).toMatchObject({ seq: cys.seq, payload: { replayed: 0 } });
    bos.client.received.length = 0;
    bos.client.send({ op: "resume", topic, after_seq: bos.seq });
    await bos.client.next((e) => e.payload.resumed === true);
    expect(types(await all(bos.client))).toHaveLength(5);
    // The names Perch uses for what one person hears are not topics anybody can ask for.
    cys.client.send({ op: "subscribe", topics: [personalTopic(ws, ada.id)] });
    expect((await cys.client.next((e) => e.type === "error")).payload.code).toBe("validation");
    for (const one of [laptop, phone, bos, cys]) await one.client.close();
  }, 20_000);

  test("a private channel is heard of by who is let in, and by who is taken out", async () => {
    const [bos, cys] = [await listen(bo), await listen(cy)];
    const room = await made("/channels", ada, { type: "private", name: "plans" });
    expect(types(await all(bos.client))).toEqual([]);
    const added = await call(`/channels/${room.id}/members`, ada, "POST", { user_id: bo.id });
    expect(added.ok).toBe(true);
    await made(`/channels/${room.id}/messages`, ada, { text: "welcome" });
    const removed = await call(`/channels/${room.id}/members/${bo.id}`, ada, "DELETE");
    expect(removed.status).toBe(204);
    await made(`/channels/${room.id}/messages`, ada, { text: "he is gone" });
    expect(types(await all(bos.client))).toEqual([
      "channel.updated",
      "message.created",
      "channel.updated",
    ]);
    expect(await all(cys.client)).toEqual([]);

    // A public one is everybody's, as it was.
    const open = await made("/channels", ada, { type: "public", name: "open" });
    await made(`/channels/${open.id}/messages`, ada, { text: "hello" });
    expect(types(await all(cys.client))).toEqual(["channel.created", "message.created"]);
    for (const one of [bos, cys]) await one.client.close();
  }, 20_000);

  test("what bots do in a private room is told there too", async () => {
    const room = await made("/channels", ada, { type: "private", name: "bots" });
    const said = await made(`/channels/${room.id}/messages`, ada, { text: "go" });
    const [adas, cys] = [await listen(ada), await listen(cy)];
    const about = { workspaceId: ws, threadRootId: said.id };
    await booted.bus.publish("thread.facts_updated", { ...about, key: "plan" });
    await booted.bus.publish("bot.chain_breaker", { ...about, chainId: said.id, reason: "spent" });
    await booted.bus.publish("bot.installed", {
      workspaceId: ws,
      channelId: room.id,
      botId: Bun.randomUUIDv7(),
    });
    expect(types(await all(adas.client))).toEqual([
      "thread.facts_updated",
      "bot.chain_breaker",
      "bot.installed",
    ]);
    expect(await all(cys.client)).toEqual([]);
    for (const one of [adas, cys]) await one.client.close();
  }, 20_000);

  test("the audit log's own event goes to those who may read the log", async () => {
    const [adas, bos] = [await listen(ada), await listen(bo)];
    expect((await call("/audit", bo, "GET")).status).toBe(403);
    expect((await call("", ada, "PATCH", { name: "Heard" })).status).toBe(200);
    const logged = (await all(adas.client)).filter((e) => e.type === "audit.logged");
    expect(logged.map((e) => e.payload.action)).toEqual(["workspace.updated"]);
    expect((await all(bos.client)).map((e) => e.type)).toEqual(["workspace.updated"]);
    for (const one of [adas, bos]) await one.client.close();
  }, 20_000);

  test("an api that restarted and has said more since than a client had heard is a gap", async () => {
    // What a client had from an api that had just begun to count: seqs of an earlier life.
    const { client } = await listen(ada);
    for (let i = 0; i < 3; i++) await call("", ada, "PATCH", { name: `N${i}` });
    client.send({ op: "resume", topic: `ws:${ws}`, after_seq: 2 });
    expect((await client.next((e) => e.type === "resync")).payload.oldest).toBeGreaterThan(3);
    await client.close();
  }, 20_000);

  test("a client that cannot take all it missed is hung up on once, whatever was still to be sent", async () => {
    const { client, seq } = await listen(ada);
    const changes = ["x".repeat(500_000)];
    for (let i = 0; i < 60; i++) {
      await booted.bus.publish("workspace.updated", { workspaceId: ws, changes });
      await client.next((e) => e.type === "workspace.updated");
    }
    const closed = new Promise((resolve) => client.socket.addEventListener("close", resolve));
    const slow = () => logged.filter((line) => line.includes("reads too slowly")).length;
    const before = slow();
    // Thirty megabytes in one go, which is more than a socket may have waiting.
    client.send({ op: "resume", topic: `ws:${ws}`, after_seq: seq });
    await closed;
    expect(slow() - before).toBe(1);
  }, 30_000);

  test("a client that stops reading is hung up on, not left with a hole", async () => {
    // A client of our own, since a WebSocket cannot be told to stop reading.
    const { hostname, port } = new URL(base);
    const token = await rest<{ token: string }>("/api/me/tokens", ada.cookie, {
      method: "POST",
      json: { name: "slow", scopes: ["read"] },
    });
    const before = booted.ws.size;
    let ended = false;
    const socket = connect(Number(port), hostname);
    socket.on("close", () => {
      ended = true;
    });
    socket.on("error", () => {});
    socket.write(
      [
        "GET /api/ws HTTP/1.1",
        `Host: ${hostname}:${port}`,
        `Authorization: Bearer ${token.token}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")}`,
        "\r\n",
      ].join("\r\n"),
    );
    await new Promise((resolve) => socket.once("data", resolve));
    const op = Buffer.from(JSON.stringify({ op: "subscribe", topics: [`ws:${ws}`] }));
    // Masked with zeroes, which leaves the bytes as they are.
    socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | op.length, 0, 0, 0, 0]), op]));
    await Bun.sleep(300);
    expect(booted.ws.size).toBe(before + 1);
    socket.pause();
    const changes = ["x".repeat(500_000)];
    for (let i = 0; i < 200 && booted.ws.size > before; i++) {
      await booted.bus.publish("workspace.updated", { workspaceId: ws, changes });
      await Bun.sleep(1);
    }
    expect(booted.ws.size).toBe(before);
    socket.resume();
    for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(50);
    expect(ended).toBe(true);
    socket.destroy();
  }, 30_000);
});

/** A socket lasts no longer than the credential that opened it (ADR-0199). */
describe("the end of a credential", () => {
  let ada: { cookie: string; id: string };
  let bo: { cookie: string; id: string };
  let ws = "";

  beforeAll(async () => {
    ada = await signUp("Ada", "ada-ends@example.test");
    bo = await signUp("Bo", "bo-ends@example.test");
    ws = (
      await rest<{ id: string }>("/api/workspaces", ada.cookie, {
        method: "POST",
        json: { name: "Ends" },
      })
    ).id;
  });

  /** An open socket that is subscribed to the workspace, and when and how it closes. */
  async function listening(headers: Record<string, string>) {
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws`, { headers });
    const client = new Client(socket);
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    client.send = (op) => socket.readyState === 1 && socket.send(JSON.stringify(op));
    await client.next((e) => e.type === "hello");
    client.send({ op: "subscribe", topics: [`ws:${ws}`] });
    await client.next((e) => e.type === "subscribed");
    return { client, closed, within: (ms: number) => Promise.race([closed, Bun.sleep(ms)]) };
  }
  const mint = (extra: Record<string, unknown> = {}) =>
    rest<{ id: string; token: string }>("/api/me/tokens", ada.cookie, {
      method: "POST",
      json: { name: "socket", scopes: ["write"], ...extra },
    });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const renamed = async (name: string) =>
    rest(`/api/workspaces/${ws}`, ada.cookie, { method: "PATCH", json: { name } });
  const auth = async (path: string, cookie: string, json: unknown = {}) =>
    await fetch(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", origin: base },
      body: JSON.stringify(json),
    });
  const signIn = async (email: string) =>
    cookiesFrom(
      await auth("sign-in/email", "", { email, password: "correct horse battery staple" }),
    );

  test("revoking a token closes its sockets at once, and no others", async () => {
    const [gone, kept] = [await mint(), await mint()];
    const [one, other] = [await listening(bearer(gone.token)), await listening(bearer(kept.token))];
    const res = await fetch(`${base}/api/me/tokens/${gone.id}`, {
      method: "DELETE",
      headers: { cookie: ada.cookie, origin: base },
    });
    expect(res.status).toBe(204);
    expect(await one.within(1_000)).toBe(1008);
    one.client.received.length = 0;
    await renamed("After");
    await other.client.next((e) => e.type === "workspace.updated");
    expect(one.client.received).toEqual([]);
    await other.client.close();
  }, 20_000);

  test("a token's own end closes its sockets when it comes", async () => {
    const token = await mint({ expires_at: new Date(Date.now() + 1_000).toISOString() });
    const one = await listening(bearer(token.token));
    expect(await one.within(3_000)).toBe(1008);
  }, 20_000);

  test("signing out closes that session's sockets, and signing out everywhere the rest", async () => {
    const [laptop, phone, tablet] = [
      await signIn("ada-ends@example.test"),
      await signIn("ada-ends@example.test"),
      await signIn("ada-ends@example.test"),
    ];
    const sockets = {
      laptop: await listening({ cookie: laptop }),
      phone: await listening({ cookie: phone }),
      tablet: await listening({ cookie: tablet }),
    };
    await booted.db.db
      .insert(schema.memberships)
      .values({ workspaceId: ws, userId: bo.id, role: "member" });
    const bos = await listening({ cookie: bo.cookie });

    expect((await auth("sign-out", laptop)).status).toBe(200);
    expect(await sockets.laptop.within(1_000)).toBe(1008);
    expect(await sockets.phone.within(100)).toBeUndefined();

    expect((await auth("revoke-other-sessions", phone)).status).toBe(200);
    expect(await sockets.tablet.within(1_000)).toBe(1008);
    expect(await sockets.phone.within(100)).toBeUndefined();

    expect((await auth("revoke-sessions", phone)).status).toBe(200);
    expect(await sockets.phone.within(1_000)).toBe(1008);
    expect(await bos.within(100)).toBeUndefined();
    await bos.client.close();
    // That was every session of hers, the one this suite signed up with included.
    ada = { ...ada, cookie: await signIn("ada-ends@example.test") };

    // The cookie still has the session in it, and is not believed: a socket asks the session's row
    // before it opens.
    const res = await fetch(`${base}/api/ws`, {
      headers: { cookie: laptop, upgrade: "websocket", connection: "upgrade" },
    });
    expect(res.status).toBe(403);
  }, 30_000);

  test("a new password closes the sockets of every other session", async () => {
    const email = "cleo-ends@example.test";
    const cleo = await signUp("Cleo", email);
    await booted.db.db
      .insert(schema.memberships)
      .values({ workspaceId: ws, userId: cleo.id, role: "member" });
    const [lost, here] = [await signIn(email), await signIn(email)];
    const [lostSocket, bos] = [
      await listening({ cookie: lost }),
      await listening({ cookie: bo.cookie }),
    ];
    const changed = await auth("change-password", here, {
      currentPassword: "correct horse battery staple",
      newPassword: "another good password",
    });
    expect(changed.status).toBe(200);
    expect(await lostSocket.within(1_000)).toBe(1008);

    // The browser it was changed in goes on with the session it was given for it, until a reset.
    const kept = await listening({ cookie: cookiesFrom(changed) });
    await auth("request-password-reset", "", { email });
    const [asked] = await booted.db.db
      .select()
      .from(schema.authVerification)
      .where(like(schema.authVerification.identifier, "reset-password:%"));
    const token = asked?.identifier.replace("reset-password:", "");
    const reset = await auth("reset-password", "", { token, newPassword: "a third password" });
    expect(reset.status).toBe(200);
    expect(await kept.within(1_000)).toBe(1008);
    expect(await bos.within(100)).toBeUndefined();
    await bos.client.close();
  }, 30_000);

  test("signing out everywhere closes every socket at once, however many old sessions there are", async () => {
    const [person] = await booted.db.db
      .select({ authUserId: schema.users.authUserId })
      .from(schema.users)
      .where(eq(schema.users.id, ada.id));
    if (!person) throw new Error("no such user");
    // Ones that ran out stay in the table, and better-auth names no more than a hundred of the
    // sessions it ends. These come before the live ones.
    await booted.db.db
      .delete(schema.authSession)
      .where(eq(schema.authSession.userId, person.authUserId));
    await booted.db.db.insert(schema.authSession).values(
      Array.from({ length: 130 }, () => ({
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        userId: person.authUserId,
        expiresAt: new Date(Date.now() - 86_400_000),
      })),
    );
    const [lost, here] = [
      await signIn("ada-ends@example.test"),
      await signIn("ada-ends@example.test"),
    ];
    const [theirs, hers] = [await listening({ cookie: lost }), await listening({ cookie: here })];
    const bos = await listening({ cookie: bo.cookie });
    expect((await auth("revoke-sessions", here)).status).toBe(200);
    expect(await theirs.within(1_000)).toBe(1008);
    expect(await hers.within(1_000)).toBe(1008);
    expect(await bos.within(100)).toBeUndefined();
    await bos.client.close();
    ada = { ...ada, cookie: await signIn("ada-ends@example.test") };
  }, 30_000);

  test("a credential that went without anybody saying so is found out by the next op", async () => {
    const token = await mint();
    const cookie = await signIn("ada-ends@example.test");
    const [byToken, bySession] = [
      await listening(bearer(token.token)),
      await listening({ cookie }),
    ];
    const [channel] = await booted.db.db
      .insert(schema.channels)
      .values({ workspaceId: ws, type: "public", name: "general" })
      .returning();
    if (!channel) throw new Error("channel insert failed");
    const hearing = await listening({ cookie: ada.cookie });
    hearing.client.send({ op: "subscribe", topics: [`channel:${channel.id}`] });
    await hearing.client.next((e) => e.topic === `channel:${channel.id}`);

    await booted.db.db.delete(schema.apiTokens).where(eq(schema.apiTokens.id, token.id));
    byToken.client.send({ op: "typing", channelId: channel.id });
    expect(await byToken.within(1_000)).toBe(1008);
    const value = /better-auth\.session_token=([^;]+)/.exec(cookie)?.[1] ?? "";
    const row = decodeURIComponent(value).split(".")[0] ?? "";
    const dropped = await booted.db.db
      .delete(schema.authSession)
      .where(eq(schema.authSession.token, row))
      .returning();
    expect(dropped).toHaveLength(1);
    bySession.client.send({ op: "ping", ts: 1 });
    expect(await bySession.within(1_000)).toBe(1008);

    hearing.client.send({ op: "ping", ts: 2 });
    await hearing.client.next((e) => e.type === "pong");
    expect(hearing.client.received.filter((e) => e.type === "typing")).toEqual([]);
    await hearing.client.close();
  }, 20_000);
});
