import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { echoScript, FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { insertBot, insertBotToolCall, startRun } from "../src/repos/bots.ts";
import { markThreadRead } from "../src/repos/messages.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 2.10 (spec §5.7 "approval inbox: one queue …, batch approve, snooze", §7.1 `/api/inbox`).
 *
 * The acceptance is the first test: an agent asks for a permission, the inbox says so, answering it
 * from the session resolves the item. The rest covers the other queues — a mention — and the two
 * things a person can do to a row without going anywhere: put it away, or come back to it later.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";

const fake = new FakeEngine({
  script: (turn, ctx) => {
    if (turn.text.startsWith("ask:")) {
      return [
        { type: "tool_call", id: "c1", name: "fs.write", args: { path: "a.txt" } },
        { type: "permission", id: `p-${ctx.round}`, tool: "fs.write", args: { path: "a.txt" } },
        { type: "done" },
      ];
    }
    return echoScript(turn, ctx);
  },
});

beforeAll(async () => {
  booted = await bootTestApp({}, { engines: [fake], sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-inbox-api-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await call("/api/me", cookie)) as { body: { id: string; handle: string } };
  return { cookie, id: me.body.id, handle: me.body.handle };
}

async function readyProject(cookie: string, ws: string, name: string): Promise<string> {
  const created = (await call(`/api/workspaces/${ws}/projects`, cookie, {
    method: "POST",
    json: { name },
  })) as { body: { id: string } };
  const id = created.body.id;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/projects/${id}`, cookie)) as {
      body: { status: string; status_message: string | null };
    };
    if (res.body.status === "ready") return id;
    if (res.body.status === "error" || Date.now() > deadline) {
      throw new Error(`project ${res.body.status}: ${res.body.status_message}`);
    }
    await Bun.sleep(50);
  }
}

type Item = {
  id: string;
  kind: string;
  ref_type: string;
  ref_id: string;
  status: string;
  title: string;
  body: string;
  url: string | null;
  snoozed_until: string | null;
};

describe("the inbox (task 2.10)", () => {
  let ada = { cookie: "", id: "", handle: "" };
  let bo = { cookie: "", id: "", handle: "" };
  let ws = "";
  let project = "";
  let channel = "";

  const inbox = async (cookie: string, query = "") => {
    const res = (await call(`/api/inbox${query}`, cookie)) as {
      body: { items: Item[]; open: number; total: number };
    };
    return res.body;
  };

  const untilItem = async (cookie: string, kind: string): Promise<Item> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const found = (await inbox(cookie)).items.find((row) => row.kind === kind);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no ${kind} item arrived`);
      await Bun.sleep(20);
    }
  };

  beforeAll(async () => {
    const stamp = Date.now();
    ada = await signUp("Ada", `ada-inbox-${stamp}@perch.test`);
    bo = await signUp("Bo", `bo-inbox-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", ada.cookie, {
      method: "POST",
      json: { name: "Inbox Nest" },
    })) as { body: { id: string } };
    ws = made.body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, ada.cookie, {
      method: "POST",
      json: { email: `bo-inbox-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect((await call(`/api/invites/${token}/accept`, bo.cookie, { method: "POST" })).status).toBe(
      200,
    );
    const room = (await call(`/api/workspaces/${ws}/channels`, ada.cookie, {
      method: "POST",
      json: { type: "public", name: "general" },
    })) as { body: { id: string } };
    channel = room.body.id;
    expect(
      (
        await call(`/api/workspaces/${ws}/channels/${channel}/members`, bo.cookie, {
          method: "POST",
          json: {},
        })
      ).status,
    ).toBe(200);
    project = await readyProject(ada.cookie, ws, "Agentic");
  }, 90_000);

  test("a permission an agent is waiting on lands in the inbox, and answering it clears it", async () => {
    const created = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, ada.cookie, {
      method: "POST",
      json: { engine: "fake", title: "Write a file", prompt: "ask: write a file" },
    })) as { status: number; body: { id: string } };
    expect(created.status).toBe(201);
    const session = created.body.id;

    const item = await untilItem(ada.cookie, "permission");
    expect(item).toMatchObject({
      kind: "permission",
      ref_type: "session_permission",
      ref_id: `${session}:p-1`,
      status: "open",
      title: "Write a file",
      body: "fs.write",
    });
    expect(item.url).toContain(`session=${session}`);
    // It is Ada's: the queue is personal, and nobody else is asked.
    expect((await inbox(bo.cookie)).items).toHaveLength(0);

    const answered = await call(`/api/sessions/${session}/permissions/p-1`, ada.cookie, {
      method: "POST",
      json: { answer: "allow" },
    });
    expect(answered.status).toBe(200);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const still = (await inbox(ada.cookie)).items.find((row) => row.id === item.id);
      if (!still) break;
      if (Date.now() > deadline) throw new Error("the permission item stayed open");
      await Bun.sleep(20);
    }
    const resolved = (await inbox(ada.cookie, "?status=resolved")).items.find(
      (row) => row.id === item.id,
    );
    expect(resolved?.status).toBe("resolved");
  }, 60_000);

  test("a permission leaves the inbox with its round, snoozed or stopped", async () => {
    const ask = async () => {
      const made = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, ada.cookie, {
        method: "POST",
        json: { engine: "fake", title: "Ask", prompt: "ask: write a file" },
      })) as { body: { id: string } };
      const item = await untilItem(ada.cookie, "permission");
      expect(item.ref_id).toBe(`${made.body.id}:p-1`);
      return { session: made.body.id, item: item.id };
    };
    const untilResolved = async (id: string) => {
      const deadline = Date.now() + 3_000;
      while (!(await inbox(ada.cookie, "?status=resolved")).items.some((row) => row.id === id)) {
        if (Date.now() > deadline) throw new Error("the permission item stayed");
        await Bun.sleep(20);
      }
    };
    // Snoozed and then answered in the pane: it must not wake up later for nothing.
    const first = await ask();
    await call(`/api/inbox/${first.item}/snooze`, ada.cookie, {
      method: "POST",
      json: { until: new Date(Date.now() + 60_000).toISOString() },
    });
    await call(`/api/sessions/${first.session}/permissions/p-1`, ada.cookie, {
      method: "POST",
      json: { answer: "allow" },
    });
    await untilResolved(first.item);
    // Stopped: nobody is waiting for the answer any more.
    const second = await ask();
    await call(`/api/sessions/${second.session}/cancel`, ada.cookie, { method: "POST" });
    await untilResolved(second.item);
  }, 60_000);

  test("being named puts one line in the inbox of whoever was named", async () => {
    const said = (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, ada.cookie, {
      method: "POST",
      json: { text: `<@${bo.handle}> can you look at the deploy?` },
    })) as { status: number; body: { id: string } };
    expect(said.status).toBe(201);

    const item = await untilItem(bo.cookie, "mention");
    expect(item).toMatchObject({ ref_type: "message", ref_id: said.body.id, status: "open" });
    expect(item.title).toBe("Ada named you in #general");
    expect(item.body).toContain("look at the deploy");
    // It opens at what was said, not at the end of the channel.
    expect(item.url).toEndWith(`/home/${channel}?message=${said.body.id}`);
    // Naming yourself is not something that needs you.
    expect((await inbox(ada.cookie)).items.some((row) => row.kind === "mention")).toBe(false);
  }, 60_000);

  test("a reply in a thread you are in is one line for the thread, until it is read", async () => {
    const say = async (cookie: string, text: string, root?: string) =>
      (
        (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, cookie, {
          method: "POST",
          json: { text, ...(root ? { thread_root_id: root } : {}) },
        })) as { body: { id: string } }
      ).body.id;
    const root = await say(ada.cookie, "who has the staging key?");
    await say(bo.cookie, "me", root);
    const last = await say(bo.cookie, "it is in the vault", root);
    const deadline = Date.now() + 10_000;
    let item = await untilItem(ada.cookie, "reply");
    while (!item.body.includes("vault")) {
      if (Date.now() > deadline) throw new Error("the line stayed at the first reply");
      await Bun.sleep(20);
      item = await untilItem(ada.cookie, "reply");
    }
    expect(item).toMatchObject({
      ref_type: "thread",
      ref_id: root,
      title: "Bo replied in a thread in #general",
      body: "it is in the vault",
    });
    expect(item.url).toEndWith(`?message=${last}`);
    // The Threads section asks for both kinds a thread can put there.
    const threads = await inbox(ada.cookie, "?kind=chain,reply");
    expect(threads.items.map((row) => row.id)).toEqual([item.id]);
    expect((await call("/api/inbox?kind=chain,nonsense", ada.cookie)).status).toBe(422);
    // Bo wrote it, and is told of nothing.
    expect((await inbox(bo.cookie)).items.some((row) => row.kind === "reply")).toBe(false);

    const left: string[] = [];
    const off = booted.bus.subscribe("inbox.resolved", (event) => {
      left.push(event.payload.inboxItemId);
    });
    await call(`/api/workspaces/${ws}/channels/${channel}/read`, ada.cookie, {
      method: "POST",
      json: { message_id: last },
    });
    off();
    expect(left).toEqual([item.id]);
    expect((await inbox(ada.cookie)).items.some((row) => row.id === item.id)).toBe(false);
  }, 60_000);

  test("a reply that was read before its line was written leaves none", async () => {
    const say = async (cookie: string, text: string, root?: string) =>
      (
        (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, cookie, {
          method: "POST",
          json: { text, ...(root ? { thread_root_id: root } : {}) },
        })) as { body: { id: string } }
      ).body.id;
    const root = await say(ada.cookie, "is the door open?");
    // Ada has the thread on screen: it is read the moment it is there, ahead of everything else.
    const off = booted.bus.subscribeTopic(`ws:${ws}`, async (event) => {
      if (event.type !== "message.created") return;
      const { messageId } = event.payload as { messageId: string };
      const { db } = booted.db;
      await markThreadRead(db, {
        userId: ada.id,
        threadRootId: root,
        lastReadMessageId: messageId,
      });
    });
    await say(bo.cookie, "it is now", root);
    off();
    expect((await inbox(ada.cookie)).items.filter((row) => row.ref_id === root)).toEqual([]);
  }, 60_000);

  const post = async (cookie: string, text: string, root?: string) =>
    (
      (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, cookie, {
        method: "POST",
        json: { text, ...(root ? { thread_root_id: root } : {}) },
      })) as { body: { id: string } }
    ).body.id;
  /** What one person's queue is told while something happens. */
  const told = async (userId: string, during: () => Promise<void>) => {
    const heard: { type: string; id: string }[] = [];
    const off = booted.bus.subscribeTopic(`inbox:${userId}`, (event) => {
      heard.push({
        type: event.type,
        id: (event.payload as { inboxItemId: string }).inboxItemId,
      });
    });
    await during();
    off();
    return heard;
  };

  test("a deleted message takes its words out of every inbox, dealt with or not", async () => {
    const mine = async () =>
      (await inbox(bo.cookie, "?status=all&limit=200")).items.filter(
        (row) => row.ref_id === named || row.ref_id === seen || row.ref_id === root,
      );
    const root = await post(bo.cookie, "how do I get in?");
    const named = await post(ada.cookie, `<@${bo.handle}> the password is hunter2`);
    const seen = await post(ada.cookie, `<@${bo.handle}> or hunter3`);
    const answer = await post(ada.cookie, "try hunter4", root);
    const lines = await mine();
    expect(lines.map((row) => row.body).join()).toContain("hunter2");
    expect(lines).toHaveLength(3);
    const done = lines.find((row) => row.ref_id === seen);
    await call(`/api/inbox/${done?.id}/resolve`, bo.cookie, { method: "POST" });

    const heard = await told(bo.id, async () => {
      for (const id of [named, seen, answer]) {
        const path = `/api/workspaces/${ws}/messages/${id}`;
        expect((await call(path, ada.cookie, { method: "DELETE" })).status).toBe(204);
      }
    });
    const after = await mine();
    expect(after.map((row) => [row.status, row.body])).toEqual([
      ["resolved", ""],
      ["resolved", ""],
      ["resolved", ""],
    ]);
    expect(heard.map((one) => one.type)).toEqual(Array(3).fill("inbox.resolved"));
    expect(new Set(heard.map((one) => one.id))).toEqual(new Set(lines.map((row) => row.id)));
  }, 60_000);

  test("a deleted reply leaves a line that is about a later one alone", async () => {
    const root = await post(ada.cookie, "any news?");
    const first = await post(bo.cookie, "not yet", root);
    await post(bo.cookie, "now there is", root);
    await call(`/api/workspaces/${ws}/messages/${first}`, bo.cookie, { method: "DELETE" });
    const line = (await inbox(ada.cookie)).items.find((row) => row.ref_id === root);
    expect(line?.body).toBe("now there is");
  }, 60_000);

  test("somebody named by an edit has the same line as somebody named at once", async () => {
    const id = await post(ada.cookie, "who can look at this?");
    const mine = async () =>
      (await inbox(bo.cookie)).items.filter((row) => row.ref_id === id && row.kind === "mention");
    expect(await mine()).toEqual([]);
    const edit = (text: string) =>
      call(`/api/workspaces/${ws}/messages/${id}`, ada.cookie, { method: "PATCH", json: { text } });
    await edit(`<@${bo.handle}> can you look at this?`);
    const [line] = await mine();
    expect(line).toMatchObject({
      title: "Ada named you in #general",
      body: `@${bo.handle} can you look at this?`,
    });
    // Dealt with, and then a typing mistake put right: it is not a second mention.
    await call(`/api/inbox/${line?.id}/resolve`, bo.cookie, { method: "POST" });
    await edit(`<@${bo.handle}> can you look at that?`);
    expect(await mine()).toEqual([]);
  }, 60_000);

  test("every way out of the queue is told to the queue's own topic", async () => {
    const heard: { type: string; id: string }[] = [];
    const off = booted.bus.subscribeTopic(`inbox:${ada.id}`, (event) => {
      if (!event.type.startsWith("inbox.")) return;
      heard.push({
        type: event.type,
        id: (event.payload as { inboxItemId: string }).inboxItemId,
      });
    });
    const until = async (type: string, id: string) => {
      const deadline = Date.now() + 10_000;
      while (!heard.some((one) => one.type === type && one.id === id)) {
        if (Date.now() > deadline) throw new Error(`no ${type}: ${JSON.stringify(heard)}`);
        await Bun.sleep(20);
      }
    };
    const ask = async () => {
      const made = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, ada.cookie, {
        method: "POST",
        json: { engine: "fake", title: "Ask", prompt: "ask: write a file" },
      })) as { body: { id: string } };
      return { session: made.body.id, item: (await untilItem(ada.cookie, "permission")).id };
    };
    // Answered in the session's own pane, on another device.
    const first = await ask();
    await call(`/api/sessions/${first.session}/permissions/p-1`, ada.cookie, {
      method: "POST",
      json: { answer: "allow" },
    });
    await until("inbox.resolved", first.item);
    // Put off, and then stopped with its round.
    const second = await ask();
    await call(`/api/inbox/${second.item}/snooze`, ada.cookie, { method: "POST", json: {} });
    await until("inbox.snoozed", second.item);
    await call(`/api/sessions/${second.session}/cancel`, ada.cookie, { method: "POST" });
    await until("inbox.resolved", second.item);
    off();
  }, 60_000);

  test("what was put off comes back by itself, at the top, and says so", async () => {
    const id = await post(ada.cookie, `<@${bo.handle}> tomorrow is fine`);
    const line = (await inbox(bo.cookie)).items.find((row) => row.ref_id === id);
    await call(`/api/inbox/${line?.id}/snooze`, bo.cookie, {
      method: "POST",
      json: { until: new Date(Date.now() + 1_000).toISOString() },
    });
    const newer = await post(ada.cookie, `<@${bo.handle}> and this came meanwhile`);
    const heard = await told(bo.id, async () => {
      await Bun.sleep(1_500);
    });
    expect(heard).toEqual([{ type: "inbox.returned", id: line?.id ?? "" }]);
    const now = (await inbox(bo.cookie)).items;
    expect(now[0]).toMatchObject({ id: line?.id, status: "open", snoozed_until: null });
    expect(now[1]?.ref_id).toBe(newer);
    await call(`/api/inbox/${line?.id}/resolve`, bo.cookie, { method: "POST" });
  }, 60_000);

  test("a bot that is deleted asks nobody anything any more", async () => {
    const { db } = booted.db;
    const bot = await insertBot(db, {
      workspaceId: ws,
      ownerId: ada.id,
      handle: "releaser",
      name: "Releaser",
    });
    const [connection] = await db
      .insert(schema.connections)
      .values({
        workspaceId: ws,
        ownerType: "user",
        ownerId: ada.id,
        provider: "vercel",
        ciphertext: new Uint8Array([1]),
      })
      .returning();
    const asks = await insertBotToolCall(db, {
      workspaceId: ws,
      botId: bot.id,
      channelId: channel,
      connectionId: connection?.id ?? "",
      requestedBy: bo.id,
      tool: "deploy",
      args: {},
    });
    const run = await startRun(db, {
      workspaceId: ws,
      botId: bot.id,
      trigger: "schedule",
      status: "error",
    });
    const about = { workspaceId: ws, botId: bot.id };
    await booted.bus.publish("bot.permission_requested", {
      ...about,
      callId: asks.id,
      channelId: channel,
      tool: "vercel/deploy",
      requestedBy: bo.id,
    });
    // What went wrong is somebody else's words, and there may be a byte in them that Postgres takes in none.
    await booted.bus.publish("bot.run_failed", { ...about, runId: run.id, error: "no\0brain" });
    await booted.bus.publish("budget.exceeded", {
      workspaceId: ws,
      subjectType: "bot",
      subjectId: bot.id,
      spentUsd: 5,
      limitUsd: 5,
    });
    const of = async (cookie: string) =>
      (await inbox(cookie)).items.filter((row) => /releaser/i.test(row.title)).map((row) => row.id);
    const [bos, adas] = [await of(bo.cookie), await of(ada.cookie)];
    expect([bos.length, adas.length]).toEqual([1, 2]);

    let adasHeard: { type: string; id: string }[] = [];
    const bosHeard = await told(bo.id, async () => {
      adasHeard = await told(ada.id, async () => {
        const gone = await call(`/api/workspaces/${ws}/bots/${bot.id}`, ada.cookie, {
          method: "DELETE",
        });
        expect(gone.status).toBe(204);
      });
    });
    expect([await of(bo.cookie), await of(ada.cookie)]).toEqual([[], []]);
    expect(bosHeard).toEqual([{ type: "inbox.resolved", id: bos[0] ?? "" }]);
    expect(adasHeard.map((one) => one.id).sort()).toEqual(adas.sort());
  }, 60_000);

  test("how many wait is counted, whichever page or part of them is asked for", async () => {
    const cy = await signUp("Cy", `cy-inbox-${Date.now()}@perch.test`);
    const { db } = booted.db;
    await db.insert(schema.memberships).values({ workspaceId: ws, userId: cy.id, role: "member" });
    const from = Date.now() - 1_000_000;
    await db.insert(schema.inboxItems).values(
      Array.from({ length: 210 }, (_, i) => ({
        workspaceId: ws,
        userId: cy.id,
        kind: i % 2 ? ("mention" as const) : ("chain" as const),
        refType: "message",
        refId: `n${i}`,
        status: i < 10 ? ("snoozed" as const) : ("open" as const),
        payload: { title: `n${i}` },
        // Five to a moment, so the time alone does not say where a page ended.
        createdAt: new Date(from + Math.floor(i / 5) * 1_000),
      })),
    );
    for (const [query, total] of [
      ["", 200],
      ["?limit=1", 200],
      ["?kind=mention&limit=20", 100],
      ["?status=snoozed", 10],
      ["?status=all&limit=200", 210],
    ] as const) {
      expect(await inbox(cy.cookie, query)).toMatchObject({ open: 200, total });
    }
    // And every one of them can be come to.
    const seen: string[] = [];
    let before = "";
    for (;;) {
      const page = await inbox(cy.cookie, `?limit=60${before ? `&before=${before}` : ""}`);
      expect(page.total).toBe(200);
      seen.push(...page.items.map((row) => row.title));
      if (page.items.length < 60) break;
      before = page.items.at(-1)?.id ?? "";
    }
    expect(seen).toHaveLength(200);
    expect(new Set(seen).size).toBe(200);
    // Somebody else's item is no place in this queue.
    const theirs = (await inbox(bo.cookie, "?status=all&limit=1")).items[0]?.id;
    expect((await inbox(cy.cookie, `?before=${theirs}`)).items).toEqual([]);

    // One that comes up again is at the top, however old it was.
    await call(`/api/inbox/${before}/resolve`, cy.cookie, { method: "POST" });
    expect(await inbox(cy.cookie)).toMatchObject({ open: 199 });
  }, 60_000);

  test("put it away, or come back to it later", async () => {
    const item = (await inbox(bo.cookie)).items[0];
    if (!item) throw new Error("nothing in the inbox to act on");

    const snoozed = (await call(`/api/inbox/${item.id}/snooze`, bo.cookie, {
      method: "POST",
      json: { until: new Date(Date.now() + 60_000).toISOString() },
    })) as { status: number; body: Item };
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.status).toBe("snoozed");
    // Asleep is out of the queue, and in the one place that shows what is asleep.
    expect((await inbox(bo.cookie)).items.some((row) => row.id === item.id)).toBe(false);
    expect(
      (await inbox(bo.cookie, "?status=snoozed")).items.some((row) => row.id === item.id),
    ).toBe(true);
    // A snooze that has run out is open again, without anything having to sweep the table.
    await call(`/api/inbox/${item.id}/snooze`, bo.cookie, {
      method: "POST",
      json: { until: new Date(Date.now() + 1_000).toISOString() },
    });
    await Bun.sleep(1_100);
    expect((await inbox(bo.cookie)).items.some((row) => row.id === item.id)).toBe(true);

    const done = (await call(`/api/inbox/${item.id}/resolve`, bo.cookie, {
      method: "POST",
    })) as { status: number; body: Item };
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("resolved");
    expect((await inbox(bo.cookie)).items.some((row) => row.id === item.id)).toBe(false);

    // Somebody else's row is not there to act on at all.
    expect(
      (await call(`/api/inbox/${item.id}/resolve`, ada.cookie, { method: "POST" })).status,
    ).toBe(404);
    // A snooze into the past is not a snooze.
    expect(
      (
        await call(`/api/inbox/${item.id}/snooze`, bo.cookie, {
          method: "POST",
          json: { until: new Date(Date.now() - 1_000).toISOString() },
        })
      ).status,
    ).toBe(422);
  }, 60_000);
});
