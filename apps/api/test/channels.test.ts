import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { personalTopic } from "@perch/bus";
import { schema } from "@perch/db";
import { and, eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import type { PerchError } from "../src/errors.ts";
import { type RunningServer, serve } from "../src/server.ts";
import {
  createChannel,
  editChannel,
  joinChannel,
  normalizeChannelName,
} from "../src/services/channels.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 2.1 (spec §5.2, §6, §7.1): channels as rooms — public, private, DMs and groups; who is in
 * them; what is unread; and archiving. Messages arrive in 2.2; what is proven here is that the
 * right people see the right rooms, that joining and leaving work, and that a private channel is
 * not even a name to somebody outside it.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let ws = "";
let owner = { cookie: "", id: "" };
let member = { cookie: "", id: "" };
let outsider = { cookie: "", id: "" };

beforeAll(async () => {
  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
});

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
  const me = (await call("/api/me", cookie)) as { body: { id: string } };
  return { cookie, id: me.body.id };
}

/** Somebody new, in the workspace by an invite. */
async function joiner(name: string) {
  const email = `${name.toLowerCase()}-joiner-${Date.now()}@perch.test`;
  const person = await signUp(name, email);
  const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
    method: "POST",
    json: { email, role: "member" },
  })) as { body: { accept_url: string } };
  const token = invite.body.accept_url.split("/invite/")[1] ?? "";
  const accepted = await call(`/api/invites/${token}/accept`, person.cookie, { method: "POST" });
  expect(accepted.status).toBe(200);
  return person;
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

type ChannelBody = {
  id: string;
  type: string;
  name: string | null;
  topic: string | null;
  archived: boolean;
  member: boolean;
  unread: number;
  member_count: number;
};
type Listing = { body: { channels: ChannelBody[] } };
type Members = { body: { members: { member_id: string; name: string | null }[] } };

describe("channels (task 2.1)", () => {
  test("a name is what people type after a #", () => {
    expect(normalizeChannelName("  Release Notes ")).toBe("release-notes");
    expect(normalizeChannelName("Bug_Reports")).toBe("bug-reports");
    expect(normalizeChannelName("#general!!")).toBe("general");
    expect(() => normalizeChannelName("!!!")).toThrow();
    expect(() => normalizeChannelName("x".repeat(81))).toThrow();
  });

  test("public is for everybody, private is for the people in it", async () => {
    const stamp = Date.now();
    const robinEmail = `robin-chan-${stamp}@perch.test`;
    owner = await signUp("Wren", `wren-chan-${stamp}@perch.test`);
    member = await signUp("Robin", robinEmail);
    outsider = await signUp("Crow", `crow-chan-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Chat Nest" },
    })) as { body: { id: string } };
    ws = made.body.id;
    // Robin joins the workspace; Crow never does.
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: robinEmail, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    const accepted = await call(`/api/invites/${token}/accept`, member.cookie, { method: "POST" });
    expect(accepted.status).toBe(200);

    const general = (await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "public", name: "General Talk", topic: "anything goes" },
    })) as { status: number; body: ChannelBody };
    expect(general.status).toBe(201);
    expect(general.body.name).toBe("general-talk");
    expect(general.body.member).toBe(true);
    expect(general.body.member_count).toBe(1);

    const secret = (await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "private", name: "Secrets" },
    })) as { status: number; body: ChannelBody };
    expect(secret.status).toBe(201);

    // The same name twice is a conflict, whatever case it is typed in.
    const again = await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "public", name: "general talk" },
    });
    expect(again.status).toBe(409);

    // Robin sees the public one and not the private one, and is in neither.
    const robinSees = (await call(`/api/workspaces/${ws}/channels`, member.cookie)) as Listing;
    expect(robinSees.body.channels.map((c) => c.name)).toEqual(["general-talk"]);
    expect(robinSees.body.channels[0]?.member).toBe(false);
    const peek = await call(`/api/workspaces/${ws}/channels/${secret.body.id}`, member.cookie);
    expect(peek.status).toBe(404);

    // Somebody outside the workspace is not told the workspace exists.
    const crowSees = await call(`/api/workspaces/${ws}/channels`, outsider.cookie);
    expect(crowSees.status).toBe(404);
  });

  test("join, leave, and be added", async () => {
    const listing = (await call(`/api/workspaces/${ws}/channels`, member.cookie)) as Listing;
    const general = listing.body.channels[0];
    if (!general) throw new Error("no channel to join");

    const joined = (await call(
      `/api/workspaces/${ws}/channels/${general.id}/members`,
      member.cookie,
      { method: "POST", json: {} },
    )) as { status: number; body: Members["body"] };
    expect(joined.status).toBe(200);
    expect(joined.body.members.map((m) => m.member_id)).toContain(member.id);
    expect(joined.body.members.map((m) => m.name)).toContain("Robin");

    // Joining twice is the same membership, not a second row.
    const twice = (await call(
      `/api/workspaces/${ws}/channels/${general.id}/members`,
      member.cookie,
      {
        method: "POST",
        json: {},
      },
    )) as { body: Members["body"] };
    expect(twice.body.members.filter((m) => m.member_id === member.id)).toHaveLength(1);

    const after = (await call(`/api/workspaces/${ws}/channels`, member.cookie)) as Listing;
    expect(after.body.channels[0]?.member).toBe(true);
    expect(after.body.channels[0]?.member_count).toBe(2);

    // Leaving puts it back the way it was.
    const left = await call(
      `/api/workspaces/${ws}/channels/${general.id}/members/${member.id}`,
      member.cookie,
      { method: "DELETE" },
    );
    expect(left.status).toBe(204);
    const gone = (await call(`/api/workspaces/${ws}/channels`, member.cookie)) as Listing;
    expect(gone.body.channels[0]?.member).toBe(false);

    // The owner adds Robin from the inside, which is how a private channel fills up.
    const secret = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    const privateOne = secret.body.channels.find((c) => c.type === "private");
    if (!privateOne) throw new Error("no private channel");
    const added = await call(
      `/api/workspaces/${ws}/channels/${privateOne.id}/members`,
      owner.cookie,
      { method: "POST", json: { user_id: member.id } },
    );
    expect(added.status).toBe(200);
    const robinNowSees = (await call(`/api/workspaces/${ws}/channels`, member.cookie)) as Listing;
    expect(robinNowSees.body.channels.map((c) => c.name)).toContain("secrets");

    // Somebody who is not in the workspace cannot be put in one of its channels, by adding them
    // or by naming them when the channel is made (spec §9.1 scoping).
    const stranger = await signUp("Tern", `tern-channels-${Date.now()}@perch.test`);
    const smuggled = await call(
      `/api/workspaces/${ws}/channels/${privateOne.id}/members`,
      owner.cookie,
      { method: "POST", json: { user_id: stranger.id } },
    );
    expect(smuggled.status).toBe(404);
    const withStranger = await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "private", name: "with-a-stranger", members: [stranger.id] },
    });
    expect(withStranger.status).toBe(404);
    const still = (await call(`/api/workspaces/${ws}/channels`, stranger.cookie)) as {
      status: number;
    };
    expect(still.status).toBe(404);
  });

  test("unread is what arrived since you last read, and never your own", async () => {
    const listing = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    const general = listing.body.channels.find((c) => c.name === "general-talk");
    if (!general) throw new Error("no channel");
    await call(`/api/workspaces/${ws}/channels/${general.id}/members`, member.cookie, {
      method: "POST",
      json: {},
    });

    // Messages arrive in task 2.2; the rows are what the count is made of, so they go in directly.
    const db = booted.db.db;
    const rows = await db
      .insert(schema.messages)
      .values([
        {
          workspaceId: ws,
          channelId: general.id,
          authorType: "user" as const,
          authorId: member.id,
          blocks: [{ type: "text" as const, text: "first" }],
        },
        {
          workspaceId: ws,
          channelId: general.id,
          authorType: "user" as const,
          authorId: member.id,
          blocks: [{ type: "text" as const, text: "second" }],
        },
        {
          workspaceId: ws,
          channelId: general.id,
          authorType: "user" as const,
          authorId: owner.id,
          blocks: [{ type: "text" as const, text: "mine" }],
        },
      ])
      .returning();
    expect(rows).toHaveLength(3);

    // Two of Robin's, and never the owner's own.
    const unread = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    expect(unread.body.channels.find((c) => c.id === general.id)?.unread).toBe(2);

    // Read up to the first: one left.
    const first = rows[0];
    if (!first) throw new Error("no message");
    await db
      .insert(schema.readState)
      .values({ userId: owner.id, channelId: general.id, lastReadMessageId: first.id });
    const partly = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    expect(partly.body.channels.find((c) => c.id === general.id)?.unread).toBe(1);
  });

  test("a topic is a member's to set; archiving belongs to the admins", async () => {
    const listing = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    const general = listing.body.channels.find((c) => c.name === "general-talk");
    if (!general) throw new Error("no channel");

    const topic = (await call(`/api/workspaces/${ws}/channels/${general.id}`, member.cookie, {
      method: "PATCH",
      json: { topic: "release week" },
    })) as { status: number; body: ChannelBody };
    expect(topic.status).toBe(200);
    expect(topic.body.topic).toBe("release week");

    // Robin leaves first, so the join below is a real one: somebody in the workspace, outside
    // the channel, who could join it if it were not archived (X-test-07).
    const left = await call(
      `/api/workspaces/${ws}/channels/${general.id}/members/${member.id}`,
      member.cookie,
      { method: "DELETE" },
    );
    expect(left.status).toBe(204);

    // A member may not archive; the owner may, and it stays visible with a mark on it.
    const refused = await call(`/api/workspaces/${ws}/channels/${general.id}`, member.cookie, {
      method: "PATCH",
      json: { archived: true },
    });
    expect(refused.status).toBe(403);
    const archived = (await call(`/api/workspaces/${ws}/channels/${general.id}`, owner.cookie, {
      method: "PATCH",
      json: { archived: true },
    })) as { status: number; body: ChannelBody };
    expect(archived.status).toBe(200);
    expect(archived.body.archived).toBe(true);

    // Nobody joins an archive, not even a member of the workspace the channel is open to.
    const joinAttempt = await call(
      `/api/workspaces/${ws}/channels/${general.id}/members`,
      member.cookie,
      { method: "POST", json: {} },
    );
    expect(joinAttempt.status).toBe(409);

    // And it comes back out, open to joining again.
    const back = (await call(`/api/workspaces/${ws}/channels/${general.id}`, owner.cookie, {
      method: "PATCH",
      json: { archived: false },
    })) as { body: ChannelBody };
    expect(back.body.archived).toBe(false);
    const rejoined = await call(
      `/api/workspaces/${ws}/channels/${general.id}/members`,
      member.cookie,
      { method: "POST", json: {} },
    );
    expect(rejoined.status).toBe(200);
  });

  test("a project a channel names is one of this workspace's (A-rt-19)", async () => {
    // An id that names nothing is not found — not a foreign-key failure answered as a 500.
    const nowhere = await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "public", name: "linked-to-nothing", project_id: crypto.randomUUID() },
    });
    expect(nowhere.status).toBe(404);

    // Another workspace's project is not a link this workspace can make.
    const elsewhere = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Other Nest" },
    })) as { body: { id: string } };
    const theirs = (await call(`/api/workspaces/${elsewhere.body.id}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Theirs", key: "THEIRS" },
    })) as { status: number; body: { id: string } };
    expect(theirs.status).toBe(201);
    const foreign = await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "public", name: "linked-elsewhere", project_id: theirs.body.id },
    });
    expect(foreign.status).toBe(404);

    // This workspace's own project links as it always did.
    const ours = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Ours", key: "OURS" },
    })) as { status: number; body: { id: string } };
    expect(ours.status).toBe(201);
    const linked = (await call(`/api/workspaces/${ws}/channels`, owner.cookie, {
      method: "POST",
      json: { type: "public", name: "ours-talk", project_id: ours.body.id },
    })) as { status: number; body: { project_id: string | null } };
    expect(linked.status).toBe(201);
    expect(linked.body.project_id).toBe(ours.body.id);
  });

  test("a DM is called by who is in it, and the same two people have one", async () => {
    const start = (cookie: string, type: string, members: string[]) =>
      call(`/api/workspaces/${ws}/channels`, cookie, {
        method: "POST",
        json: { type, members },
      }) as Promise<{ status: number; body: Room }>;
    type Room = ChannelBody & { people: { member_type: string; name: string }[] };

    // Both at once, from both sides: still one room.
    const [mine, theirs] = await Promise.all([
      start(owner.cookie, "dm", [member.id]),
      start(member.cookie, "dm", [owner.id]),
    ]);
    expect(mine.status).toBe(201);
    expect(theirs.body.id).toBe(mine.body.id);
    expect(mine.body.name).toBeNull();
    // Each is told of the other.
    expect(mine.body.people).toMatchObject([{ member_type: "user", name: "Robin" }]);
    expect(theirs.body.people).toMatchObject([{ name: "Wren" }]);

    // It stays between the two of them, and is not with nobody.
    const third = await joiner("Tern");
    const widened = await call(
      `/api/workspaces/${ws}/channels/${mine.body.id}/members`,
      owner.cookie,
      { method: "POST", json: { user_id: third.id } },
    );
    expect(widened.status).toBe(409);
    expect((await start(owner.cookie, "dm", [])).status).toBe(422);
    expect((await start(owner.cookie, "group", [member.id])).status).toBe(422);

    const group = await start(owner.cookie, "group", [member.id, third.id]);
    expect(group.status).toBe(201);
    expect(group.body.people.map((one) => one.name).sort()).toEqual(["Robin", "Tern"]);
    expect((await start(third.cookie, "group", [owner.id, member.id])).body.id).toBe(group.body.id);
    // A room with a name is called by it.
    const listed = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as {
      body: { channels: Room[] };
    };
    expect(listed.body.channels.find((c) => c.name === "ours-talk")?.people).toEqual([]);
  });

  test("a private channel its last person leaves is there for who runs the workspace, and only them", async () => {
    const [ops, lone] = [await joiner("Lark"), await joiner("Finch")];
    const room = (await call(`/api/workspaces/${ws}/channels`, lone.cookie, {
      method: "POST",
      json: { type: "private", name: "ops" },
    })) as { body: ChannelBody };
    const path = `/api/workspaces/${ws}/channels/${room.body.id}`;
    const form = new FormData();
    form.set("file", new File(["turn it off and on"], "runbook.txt", { type: "text/plain" }));
    const uploaded = await fetch(`${base}/api/workspaces/${ws}/files`, {
      method: "POST",
      headers: { cookie: lone.cookie, origin: base },
      body: form,
    });
    const file = `/api/files/${((await uploaded.json()) as { id: string }).id}`;
    const blocks = [
      { type: "text", text: "the runbook is here" },
      { type: "file", fileId: file.split("/").at(-1) },
    ];
    const said = (await call(`${path}/messages`, lone.cookie, {
      method: "POST",
      json: { blocks },
    })) as { status: number };
    expect(said.status).toBe(201);
    const names = async (cookie: string) =>
      ((await call(`/api/workspaces/${ws}/channels`, cookie)) as Listing).body.channels.map(
        (one) => one.name,
      );
    // While somebody is in it, it is theirs: an owner is not told that it exists.
    expect((await call(path, owner.cookie)).status).toBe(404);
    expect(await names(owner.cookie)).not.toContain("ops");
    expect((await call(file, owner.cookie)).status).toBe(404);

    const heard: string[][] = [];
    const off = booted.bus.subscribe("channel.updated", (event) => {
      if (event.payload.channelId === room.body.id) heard.push(event.topics);
    });
    expect(
      (await call(`${path}/members/${lone.id}`, lone.cookie, { method: "DELETE" })).status,
    ).toBe(204);
    off();
    // Told so the list is right without a reload: whoever left, and whoever may open it now.
    expect(heard).toEqual([[personalTopic(ws, owner.id), personalTopic(ws, lone.id)]]);

    for (const { cookie } of [ops, lone]) {
      expect((await call(path, cookie)).status).toBe(404);
      expect((await call(`${path}/members`, cookie, { method: "POST", json: {} })).status).toBe(
        404,
      );
      expect(await names(cookie)).not.toContain("ops");
    }
    expect(await names(owner.cookie)).toContain("ops");
    expect((await call(path, owner.cookie)).body).toMatchObject({ member: false, member_count: 0 });
    expect((await call(`${path}/messages`, owner.cookie)).text).toContain("the runbook is here");
    // What was attached is a part of what was said.
    const bytes = await fetch(`${base}${file}`, { headers: { cookie: owner.cookie } });
    expect([bytes.status, await bytes.text()]).toEqual([200, "turn it off and on"]);
    expect((await call(file, ops.cookie)).status).toBe(404);
    // Looking is not being in it: nothing is said there, or sent there, from outside.
    const from = await call(`${path}/messages`, owner.cookie, {
      method: "POST",
      json: { text: "hello?" },
    });
    expect(from.status).toBe(404);
    const archived = await call(path, owner.cookie, { method: "PATCH", json: { archived: true } });
    expect(archived.status).toBe(200);
    await call(path, owner.cookie, { method: "PATCH", json: { archived: false } });
    // The other admin sees it as well, until one of them has taken it up.
    const { db } = booted.db;
    await db
      .update(schema.memberships)
      .set({ role: "admin" })
      .where(and(eq(schema.memberships.workspaceId, ws), eq(schema.memberships.userId, ops.id)));
    expect(await names(ops.cookie)).toContain("ops");
    heard.length = 0;
    const offAgain = booted.bus.subscribe("channel.updated", (event) => {
      heard.push(event.topics);
    });
    expect((await call(`${path}/members`, owner.cookie, { method: "POST", json: {} })).status).toBe(
      200,
    );
    offAgain();
    expect(heard.map((topics) => topics.toSorted())).toEqual([
      [personalTopic(ws, owner.id), personalTopic(ws, ops.id)].toSorted(),
    ]);
    expect(await names(ops.cookie)).not.toContain("ops");
    // Somebody is in it again, and lets one back in.
    const back = await call(`${path}/members`, owner.cookie, {
      method: "POST",
      json: { user_id: lone.id },
    });
    expect(back.status).toBe(200);
    expect(await names(lone.cookie)).toContain("ops");
  });

  test("two at once: joining is one membership, and a name goes to one of them", async () => {
    const deps = { db: booted.db, bus: booted.bus };
    const by = { actor: { type: "user" as const, id: owner.id }, meta: {} };
    const make = (name: string) =>
      createChannel(deps, { workspaceId: ws, type: "public", name, userId: owner.id, by });
    const outcomes = async (both: Promise<unknown>[]) =>
      (await Promise.allSettled(both))
        .map((one) => (one.status === "fulfilled" ? "ok" : (one.reason as PerchError).code))
        .sort();
    expect(await outcomes([make("launch"), make("launch")])).toEqual(["conflict", "ok"]);

    const [one, two] = [await make("one"), await make("two")];
    expect(
      await outcomes([one, two].map((channel) => editChannel(deps, channel, { name: "both" }, by))),
    ).toEqual(["conflict", "ok"]);

    const joiningBy = { actor: { type: "user" as const, id: member.id }, meta: {} };
    const join = () => joinChannel(deps, one, { userId: member.id, by: joiningBy });
    const joined = await Promise.all([join(), join()]);
    for (const members of joined) {
      expect(members.filter((row) => row.memberId === member.id)).toHaveLength(1);
    }
  });

  test("a bot in a channel is listed by its name", async () => {
    const bot = (await call(`/api/workspaces/${ws}/bots`, owner.cookie, {
      method: "POST",
      json: { handle: "grok", name: "Grok", spec: {} },
    })) as { status: number; body: { id: string } };
    expect(bot.status).toBe(201);
    const listing = (await call(`/api/workspaces/${ws}/channels`, owner.cookie)) as Listing;
    const room = listing.body.channels.find((c) => c.name === "ours-talk");
    if (!room) throw new Error("no channel");
    const installed = await call(
      `/api/workspaces/${ws}/bots/${bot.body.id}/install`,
      owner.cookie,
      { method: "POST", json: { channel_id: room.id } },
    );
    expect(installed.status).toBeLessThan(300);
    const members = (await call(
      `/api/workspaces/${ws}/channels/${room.id}/members`,
      owner.cookie,
    )) as Members;
    expect(members.body.members.map((one) => one.name).sort()).toEqual(["Grok", "Wren"]);
  });
});
