import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { identifiersIn } from "@perch/events/identifiers";
import type { Booted } from "../src/boot.ts";
import { insertBot } from "../src/repos/bots.ts";
import { insertMessage } from "../src/repos/messages.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 2.3 (spec §1 "an identifier … that unfurls when pasted", §5.2): what a Perch identifier
 * turns into. The grammar, the cards, and the rule that matters — a card is a read, so nothing
 * unfurls for somebody who could not have opened it.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let ws = "";
let slug = "";
let publicChannel = "";
let privateChannel = "";
let wren = { cookie: "", id: "" };
let robin = { cookie: "", id: "" };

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

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as unknown };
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

type Card = {
  identifier: string;
  kind: string;
  title: string;
  subtitle: string | null;
  url: string;
};

const ask = (cookie: string, identifiers: string[]) =>
  call(`/api/workspaces/${ws}/unfurl`, cookie, {
    method: "POST",
    json: { identifiers },
  }) as Promise<{ status: number; body: { cards: Card[] } }>;

describe("unfurls (task 2.3)", () => {
  test("the grammar: kinds, deep links, and what is not an identifier", () => {
    expect(identifiersIn("look at session:8f2c and project:NEST")).toEqual([
      { identifier: "session:8f2c", kind: "session", ref: "8f2c" },
      { identifier: "project:NEST", kind: "project", ref: "NEST" },
    ]);
    expect(identifiersIn("perch://channel/general is the room")).toEqual([
      { identifier: "channel:general", kind: "channel", ref: "general" },
    ]);
    // The same one twice is one card, and an unknown kind is not an identifier at all.
    expect(identifiersIn("session:abc session:abc pr:42 https://x.test/a:b")).toEqual([
      { identifier: "session:abc", kind: "session", ref: "abc" },
    ]);
  });

  test("a channel, a project and a message unfurl for the people who can see them", async () => {
    const stamp = Date.now();
    wren = await signUp("Wren", `wren-unfurl-${stamp}@perch.test`);
    robin = await signUp("Robin", `robin-unfurl-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", wren.cookie, {
      method: "POST",
      json: { name: "Unfurl Nest" },
    })) as { body: { id: string; slug: string } };
    ws = made.body.id;
    slug = made.body.slug;
    const invite = (await call(`/api/workspaces/${ws}/invites`, wren.cookie, {
      method: "POST",
      json: { email: `robin-unfurl-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, robin.cookie, { method: "POST" })).status,
    ).toBe(200);

    const open = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "public", name: "general", topic: "everything" },
    })) as { body: { id: string } };
    publicChannel = open.body.id;
    const shut = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "private", name: "founders" },
    })) as { body: { id: string } };
    privateChannel = shut.body.id;

    const project = (await call(`/api/workspaces/${ws}/projects`, wren.cookie, {
      method: "POST",
      json: { name: "The Nest", key: "NEST" },
    })) as { status: number; body: { id: string; key: string } };
    expect(project.status).toBe(201);

    const said = (await call(
      `/api/workspaces/${ws}/channels/${publicChannel}/messages`,
      wren.cookie,
      { method: "POST", json: { text: "starting on project:NEST in channel:general" } },
    )) as { body: { id: string } };

    const cards = await ask(wren.cookie, [
      "starting on project:NEST in channel:general",
      `message:${said.body.id}`,
    ]);
    expect(cards.status).toBe(200);
    expect(cards.body.cards.map((card) => card.kind)).toEqual(["project", "channel", "message"]);
    // `project:NEST` and `project:nest` are the same project: the key column is citext.
    expect(cards.body.cards[0]).toMatchObject({
      identifier: "project:NEST",
      title: "The Nest",
      subtitle: "nest",
      url: `/${slug}/code/${project.body.id}`,
    });
    expect(cards.body.cards[1]).toMatchObject({
      title: "#general",
      subtitle: "everything",
      url: `/${slug}/home/${publicChannel}`,
    });
    expect(cards.body.cards[2]).toMatchObject({
      kind: "message",
      title: "Wren",
      subtitle: "starting on project:NEST in channel:general",
      url: `/${slug}/home/${publicChannel}?message=${said.body.id}`,
    });
  }, 60_000);

  test("a private channel unfurls for the people in it and for nobody else", async () => {
    const asWren = await ask(wren.cookie, ["channel:founders"]);
    expect(asWren.body.cards).toHaveLength(1);
    expect(asWren.body.cards[0]).toMatchObject({ kind: "channel", title: "#founders" });

    // Robin is in the workspace but not in that channel: there is nothing to unfurl.
    const asRobin = await ask(robin.cookie, ["channel:founders", `channel:${privateChannel}`]);
    expect(asRobin.body.cards).toEqual([]);

    // And the public one still unfurls for them.
    const open = await ask(robin.cookie, ["channel:general"]);
    expect(open.body.cards).toHaveLength(1);
  }, 30_000);

  test("a message a bot wrote unfurls with the bot's name, and Perch's own card with Perch's", async () => {
    const { db } = booted.db;
    const bot = await insertBot(db, {
      workspaceId: ws,
      ownerId: wren.id,
      handle: "scribe",
      name: "Scribe",
    });
    const say = (authorType: "bot" | "system", authorId: string) =>
      insertMessage(db, {
        workspaceId: ws,
        channelId: publicChannel,
        authorType,
        authorId,
        blocks: [{ type: "text", text: "the build is red" }],
      });
    const [theirs, own] = [await say("bot", bot.id), await say("system", wren.id)];
    const { body } = await ask(robin.cookie, [`message:${theirs.id}`, `message:${own.id}`]);
    expect(body.cards.map(({ title, subtitle }) => [title, subtitle])).toEqual([
      ["Scribe", "the build is red"],
      ["Perch", "the build is red"],
    ]);
  });

  test("an identifier from another workspace is not a card", async () => {
    const theirs = (await call("/api/workspaces", robin.cookie, {
      method: "POST",
      json: { name: "Robin Nest" },
    })) as { body: { id: string } };
    const theirChannel = (await call(`/api/workspaces/${theirs.body.id}/channels`, robin.cookie, {
      method: "POST",
      json: { type: "public", name: "somewhere-else" },
    })) as { body: { id: string } };
    const asked = await ask(robin.cookie, [`channel:${theirChannel.body.id}`]);
    expect(asked.body.cards).toEqual([]);
  }, 30_000);

  test("a 36-character reference that is not a uuid is a name, or nothing — never a 500 (A-sm-31)", async () => {
    const odd = "a".repeat(36);
    const asked = await ask(wren.cookie, [
      `session:${odd}`,
      `project:${odd}`,
      `channel:${odd}`,
      `message:${odd}`,
    ]);
    expect(asked.status).toBe(200);
    expect(asked.body.cards).toEqual([]);

    // A channel whose name happens to be 36 characters long is found by that name.
    const long = "b".repeat(36);
    const made = await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "public", name: long },
    });
    expect(made.status).toBe(201);
    const byName = await ask(wren.cookie, [`channel:${long}`]);
    expect(byName.status).toBe(200);
    expect(byName.body.cards.map((card) => card.title)).toEqual([`#${long}`]);
  }, 30_000);

  test("a part of a session's id is a card only when it can be no other session's", async () => {
    const [project] = await booted.db.db.select().from(schema.projects);
    if (!project) throw new Error("the project of the test above is not there");
    // Two made in the same second: a UUIDv7 begins with the time.
    const twins = [
      { id: "01a2ac42-1111-7000-8000-0000000abc01", title: "Rotate the deploy key" },
      { id: "01a2ac42-2222-7000-8000-0000000def02", title: "Dark mode toggle" },
    ];
    await booted.db.db.insert(schema.codingSessions).values(
      twins.map((one) => ({
        ...one,
        workspaceId: ws,
        projectId: project.id,
        userId: wren.id,
        engine: "fake",
        modelProvider: "fake",
        modelId: "fake",
      })),
    );
    const titles = async (...identifiers: string[]) =>
      (await ask(wren.cookie, identifiers)).body.cards.map((card) => card.title);
    expect(await titles("session:01a2ac42", "session:0", "session:01a2", "session:____")).toEqual(
      [],
    );
    expect(await titles(`session:${twins[1]?.id}`)).toEqual(["Dark mode toggle"]);
    expect(await titles("session:01a2ac42-2")).toEqual(["Dark mode toggle"]);
    // The end of it is random, so little of that is enough.
    expect(await titles("session:abc01")).toEqual(["Rotate the deploy key"]);
  }, 30_000);

  test("a work item unfurls by its key and number, and a link only in the workspace it names", async () => {
    const [project] = await booted.db.db.select().from(schema.projects);
    const made = (await call(
      `/api/workspaces/${ws}/projects/${project?.id}/work-items`,
      wren.cookie,
      { method: "POST", json: { title: "Teach the runner to wait" } },
    )) as { status: number; body: { id: string; identifier: string } };
    expect(made.status).toBe(201);
    expect(made.body.identifier).toBe("NEST-1");
    const card = {
      kind: "item",
      title: "Teach the runner to wait",
      subtitle: "NEST-1 · backlog",
      url: `/${slug}/work?project=${project?.id}&item=${made.body.id}`,
    };
    const asked = await ask(robin.cookie, ["can you look at NEST-1", "NEST-99", "UTF-8"]);
    expect(asked.body.cards).toEqual([{ identifier: "item:NEST-1", ...card }]);
    const link = `perch://ws/${slug}/item/NEST-1`;
    expect((await ask(robin.cookie, [link])).body.cards).toEqual([{ identifier: link, ...card }]);
    const elsewhere = `perch://ws/${slug}-2/item/NEST-1`;
    expect((await ask(robin.cookie, [elsewhere])).body.cards).toEqual([]);

    // In a workspace of Robin's own, the same number names nothing, and nor does the item's id.
    const own = (await call("/api/workspaces", robin.cookie, {
      method: "POST",
      json: { name: "Robin Alone" },
    })) as { body: { id: string } };
    const there = await call(`/api/workspaces/${own.body.id}/unfurl`, robin.cookie, {
      method: "POST",
      json: { identifiers: ["NEST-1", `item:${made.body.id}`, link] },
    });
    expect(there.body).toEqual({ cards: [] });
  }, 30_000);
});
