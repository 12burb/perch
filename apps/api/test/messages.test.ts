import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Message, messageBlocksSchema, schema } from "@perch/db";
import { eq, sql } from "drizzle-orm";
import type { ActorContext } from "../src/auth/authorize.ts";
import type { Booted } from "../src/boot.ts";
import { getChannel } from "../src/repos/channels.ts";
import { getMessage, messagePage, updateMessageBlocks } from "../src/repos/messages.ts";
import { upsertThreadFacts } from "../src/repos/threads.ts";
import { type RunningServer, serve } from "../src/server.ts";
import {
  cutToMessage,
  edit,
  mentionedHandles,
  parseBlocks,
  remove,
} from "../src/services/messages.ts";
import { bootTestApp, planOf } from "../src/testing.ts";

/**
 * Task 2.2 (spec §5.2, §6, §7.1): what is said in a channel. Posting and paging, editing with the
 * history kept, deleting by the author and by an admin, threads with their reply counts, pins,
 * bookmarks, read state, and a mention that weighs on the channel it was said in.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let ws = "";
let channel = "";
let wren = { cookie: "", id: "", handle: "" };
let robin = { cookie: "", id: "", handle: "" };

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

type MessageBody = {
  id: string;
  thread_root_id: string | null;
  author_name: string | null;
  blocks: { type: string; text?: string }[];
  reply_count: number;
  pinned: boolean;
  bookmarked: boolean;
  edited_at: string | null;
  deleted_at: string | null;
};
type Listing = { status: number; body: { messages: MessageBody[] } };
type Channels = { body: { channels: { id: string; unread: number; mentions: number }[] } };

const say = (cookie: string, text: string, threadRootId?: string) =>
  call(`/api/workspaces/${ws}/channels/${channel}/messages`, cookie, {
    method: "POST",
    json: { text, ...(threadRootId ? { thread_root_id: threadRootId } : {}) },
  }) as Promise<{ status: number; body: MessageBody }>;

describe("messages (task 2.2)", () => {
  test("a mention is a handle in angle brackets", () => {
    expect(mentionedHandles([{ type: "text", text: "morning <@robin> and <@Wren>" }])).toEqual([
      "robin",
      "wren",
    ]);
    expect(
      mentionedHandles([{ type: "text", text: "an email@example.com is not a mention" }]),
    ).toEqual([]);
    expect(mentionedHandles([{ type: "code", code: "<@robin>" }])).toEqual([]);
  });

  test("say something, and read the channel back", async () => {
    const stamp = Date.now();
    wren = await signUp("Wren", `wren-msg-${stamp}@perch.test`);
    robin = await signUp("Robin", `robin-msg-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", wren.cookie, {
      method: "POST",
      json: { name: "Message Nest" },
    })) as { body: { id: string } };
    ws = made.body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, wren.cookie, {
      method: "POST",
      json: { email: `robin-msg-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, robin.cookie, { method: "POST" })).status,
    ).toBe(200);

    const created = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "public", name: "general" },
    })) as { body: { id: string } };
    channel = created.body.id;

    const first = await say(wren.cookie, "morning");
    expect(first.status).toBe(201);
    expect(first.body.blocks).toEqual([{ type: "text", text: "morning" }]);
    expect(first.body.author_name).toBe("Wren");

    // Robin is in the workspace but not in the channel: reading is fine, writing is not.
    const readable = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      robin.cookie,
    )) as Listing;
    expect(readable.status).toBe(200);
    expect(readable.body.messages).toHaveLength(1);
    const refused = await say(robin.cookie, "hello?");
    expect(refused.status).toBe(409);

    await call(`/api/workspaces/${ws}/channels/${channel}/members`, robin.cookie, {
      method: "POST",
      json: {},
    });
    const second = await say(robin.cookie, "morning yourself");
    expect(second.status).toBe(201);

    // Oldest first, and paging by id walks backwards from the newest.
    const all = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      wren.cookie,
    )) as Listing;
    expect(all.body.messages.map((m) => m.blocks[0]?.text)).toEqual([
      "morning",
      "morning yourself",
    ]);
    const older = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages?before=${second.body.id}`,
      wren.cookie,
    )) as Listing;
    expect(older.body.messages.map((m) => m.id)).toEqual([first.body.id]);
    const newer = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages?after=${first.body.id}`,
      wren.cookie,
    )) as Listing;
    expect(newer.body.messages.map((m) => m.id)).toEqual([second.body.id]);
  });

  test("a message sent again with its client id is the message that is already there", async () => {
    const path = `/api/workspaces/${ws}/channels/${channel}/messages`;
    const clientId = Bun.randomUUIDv7();
    const said = { text: `did this arrive? <@${robin.handle}>`, client_id: clientId };
    const send = (cookie: string, json: unknown) =>
      call(path, cookie, { method: "POST", json }) as Promise<{
        status: number;
        body: MessageBody;
      }>;
    const mentions = async () =>
      ((await call(`/api/workspaces/${ws}/channels`, robin.cookie)) as Channels).body.channels.find(
        (one) => one.id === channel,
      )?.mentions ?? 0;
    const before = await mentions();
    const told: string[] = [];
    const stop = booted.bus.subscribe("message.created", (event) => {
      told.push(event.payload.messageId);
    });

    // The answer was lost, so the client asks again; and once more, both at the same moment.
    const first = await send(wren.cookie, said);
    const again = await Promise.all([send(wren.cookie, said), send(wren.cookie, said)]);
    stop();
    expect([first, ...again].map((one) => one.status)).toEqual([201, 201, 201]);
    expect(new Set([first, ...again].map((one) => one.body.id)).size).toBe(1);
    expect(told).toEqual([first.body.id]);
    expect(await mentions()).toBe(before + 1);
    // The end of the id is the client's own, which is how it knows the message when it sees it.
    expect(first.body.id.slice(19)).toBe(clientId.slice(19));

    // It is still the same message after an edit, and nobody else's message is taken for it.
    await call(`/api/workspaces/${ws}/messages/${first.body.id}`, wren.cookie, {
      method: "PATCH",
      json: { text: "it did" },
    });
    const late = await send(wren.cookie, said);
    expect(late.body.id).toBe(first.body.id);
    expect(late.body.blocks[0]?.text).toBe("it did");
    const theirs = await send(robin.cookie, { ...said, text: "mine" });
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(first.body.id);

    // Not a time-ordered id: there is no telling how far back to look for the first one.
    expect((await send(wren.cookie, { ...said, client_id: crypto.randomUUID() })).status).toBe(422);
  });

  test("an error means that nothing was said, and saying it again says it once", async () => {
    const path = `/api/workspaces/${ws}/channels/${channel}/messages`;
    const root = await say(wren.cookie, "all of it or none");
    const json = {
      text: `counting <@${robin.handle}>`,
      thread_root_id: root.body.id,
      client_id: Bun.randomUUIDv7(),
    };
    const thread = async () =>
      (
        (await call(
          `/api/workspaces/${ws}/messages/${root.body.id}/thread`,
          wren.cookie,
        )) as Listing
      ).body.messages;
    // The message goes in before the mention is counted, and here that cannot be.
    await booted.db.db.execute(sql`alter table message_mentions rename to mentions_away`);
    try {
      expect((await call(path, wren.cookie, { method: "POST", json })).status).toBe(500);
    } finally {
      await booted.db.db.execute(sql`alter table mentions_away rename to message_mentions`);
    }
    expect((await thread()).map((one) => one.reply_count)).toEqual([0]);
    expect((await call(path, wren.cookie, { method: "POST", json })).status).toBe(201);
    expect((await thread()).map((one) => one.reply_count)).toEqual([1, 0]);
  });

  test("messages are read by id, replies and all, and only out of the channel asked", async () => {
    const root = await say(wren.cookie, "by id");
    const reply = await say(robin.cookie, "me too", root.body.id);
    const other = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "private", name: "by-id-elsewhere" },
    })) as { body: { id: string } };
    const elsewhere = (await call(
      `/api/workspaces/${ws}/channels/${other.body.id}/messages`,
      wren.cookie,
      { method: "POST", json: { text: "not in general" } },
    )) as { body: MessageBody };
    const ids = [reply.body.id, elsewhere.body.id, root.body.id].join(",");
    const found = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages?ids=${ids}`,
      wren.cookie,
    )) as Listing;
    expect(found.status).toBe(200);
    expect(found.body.messages.map((one) => one.id)).toEqual([root.body.id, reply.body.id]);
    expect(
      (await call(`/api/workspaces/${ws}/channels/${channel}/messages?ids=nope`, wren.cookie))
        .status,
    ).toBe(422);
  });

  test("a long thread is read a page at a time, from its end to its first reply", async () => {
    const root = await say(wren.cookie, "a long one");
    const replies: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      replies.push((await say(wren.cookie, `reply ${i}`, root.body.id)).body.id);
    }
    const page = async (query: string) => {
      const res = (await call(
        `/api/workspaces/${ws}/messages/${root.body.id}/thread?${query}`,
        wren.cookie,
      )) as Listing;
      return res.body.messages.map((one) => one.id);
    };
    // The newest replies, with what they answer in front of them.
    expect(await page("limit=3")).toEqual([root.body.id, ...replies.slice(4)]);
    // Then the replies alone, further back each time.
    expect(await page(`limit=3&before=${replies[4]}`)).toEqual(replies.slice(1, 4));
    expect(await page(`limit=3&before=${replies[1]}`)).toEqual(replies.slice(0, 1));
    expect(await page(`limit=3&after=${replies[2]}`)).toEqual(replies.slice(3, 6));
  });

  test("editing keeps what it said before; only the author may", async () => {
    const posted = await say(wren.cookie, "a first draft");
    const edited = (await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
      method: "PATCH",
      json: { text: "a second draft" },
    })) as { status: number; body: MessageBody };
    expect(edited.status).toBe(200);
    expect(edited.body.blocks[0]?.text).toBe("a second draft");
    expect(edited.body.edited_at).not.toBeNull();

    const history = (await call(
      `/api/workspaces/${ws}/messages/${posted.body.id}/edits`,
      wren.cookie,
    )) as { body: { edits: { blocks: { text?: string }[] }[] } };
    expect(history.body.edits).toHaveLength(1);
    expect(history.body.edits[0]?.blocks[0]?.text).toBe("a first draft");

    const notYours = await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { text: "not yours to change" },
    });
    expect(notYours.status).toBe(403);
  });

  test("a thread hangs off a message and counts its replies", async () => {
    const root = await say(wren.cookie, "who is deploying today?");
    const reply = await say(robin.cookie, "me", root.body.id);
    expect(reply.status).toBe(201);
    expect(reply.body.thread_root_id).toBe(root.body.id);

    // A reply to a reply joins the same thread rather than starting one.
    const deeper = await say(wren.cookie, "thanks", reply.body.id);
    expect(deeper.body.thread_root_id).toBe(root.body.id);

    const thread = (await call(
      `/api/workspaces/${ws}/messages/${reply.body.id}/thread`,
      wren.cookie,
    )) as Listing;
    expect(thread.body.messages.map((m) => m.blocks[0]?.text)).toEqual([
      "who is deploying today?",
      "me",
      "thanks",
    ]);

    // The channel shows the root with its count, and not the replies themselves.
    const channelFlow = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      wren.cookie,
    )) as Listing;
    const shown = channelFlow.body.messages.find((m) => m.id === root.body.id);
    expect(shown?.reply_count).toBe(2);
    expect(channelFlow.body.messages.map((m) => m.blocks[0]?.text)).not.toContain("me");
  });

  test("what the bots of a thread wrote down is read by whoever reads the thread", async () => {
    const room = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "private", name: "planning-facts" },
    })) as { body: { id: string } };
    const root = (await call(
      `/api/workspaces/${ws}/channels/${room.body.id}/messages`,
      wren.cookie,
      { method: "POST", json: { text: "what do we know?" } },
    )) as { body: MessageBody };
    const bot = { type: "bot" as const, id: crypto.randomUUID() };
    await upsertThreadFacts(
      booted.db.db,
      root.body.id,
      // The chain's own rails are kept in the same place, and are nobody's notes.
      { deadline: "Friday", "chain.stopped": true },
      bot,
    );
    const facts = (cookie: string, id = root.body.id) => call(`/api/threads/${id}/facts`, cookie);
    const read = await facts(wren.cookie);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({
      facts: [
        { key: "deadline", value: "Friday", updated_by: bot, updated_at: expect.any(String) },
      ],
    });
    // Robin is not in that room, so there is no such thread; nor is there one nobody began.
    expect((await facts(robin.cookie)).status).toBe(404);
    expect((await facts(wren.cookie, crypto.randomUUID())).status).toBe(404);
    // Once nobody is left in it, it is there for the owner to look into: its notes as well.
    await call(`/api/workspaces/${ws}/channels/${room.body.id}/members/${wren.id}`, wren.cookie, {
      method: "DELETE",
    });
    expect((await facts(wren.cookie)).body).toEqual(read.body);
    expect((await facts(robin.cookie)).status).toBe(404);
  });

  test("pins belong to the channel, bookmarks to the person", async () => {
    const posted = await say(wren.cookie, "the runbook is here");
    const pinned = (await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
      method: "PATCH",
      json: { pinned: true },
    })) as { body: MessageBody };
    expect(pinned.body.pinned).toBe(true);
    const pins = (await call(
      `/api/workspaces/${ws}/channels/${channel}/pins`,
      robin.cookie,
    )) as Listing;
    expect(pins.body.messages.map((m) => m.id)).toContain(posted.body.id);

    // A bookmark is one person's own.
    await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { bookmarked: true },
    });
    const robinsLater = (await call(`/api/workspaces/${ws}/bookmarks`, robin.cookie)) as Listing;
    expect(robinsLater.body.messages.map((m) => m.id)).toContain(posted.body.id);
    const wrensLater = (await call(`/api/workspaces/${ws}/bookmarks`, wren.cookie)) as Listing;
    expect(wrensLater.body.messages.map((m) => m.id)).not.toContain(posted.body.id);

    const unpinned = (await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { pinned: false },
    })) as { body: MessageBody };
    expect(unpinned.body.pinned).toBe(false);
  });

  test("a mention weighs on the channel, and reading clears what is unread", async () => {
    await say(wren.cookie, `over to you <@${robin.handle}>`);
    const weighed = (await call(`/api/workspaces/${ws}/channels`, robin.cookie)) as Channels;
    const row = weighed.body.channels.find((c) => c.id === channel);
    expect(row?.mentions).toBeGreaterThan(0);
    expect(row?.unread).toBeGreaterThan(0);

    const latest = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      robin.cookie,
    )) as Listing;
    const last = latest.body.messages.at(-1);
    if (!last) throw new Error("no messages");
    const marked = await call(`/api/workspaces/${ws}/channels/${channel}/read`, robin.cookie, {
      method: "POST",
      json: { message_id: last.id },
    });
    expect(marked.status).toBe(204);

    // A reply in a thread is not in the channel's flow, so it does not make the channel unread —
    // otherwise reading the channel could never clear it.
    const root = latest.body.messages[0];
    if (!root) throw new Error("no root");
    await say(wren.cookie, "one more thing", root.id);
    const quiet = (await call(`/api/workspaces/${ws}/channels`, robin.cookie)) as Channels;
    const after = quiet.body.channels.find((c) => c.id === channel);
    expect(after?.unread).toBe(0);
    expect(after?.mentions).toBe(0);
  });

  test("a reply is unread for whoever is in the thread, until the thread or the channel is read", async () => {
    const unread = async (cookie: string) => {
      const { body } = (await call(`/api/workspaces/${ws}/channels`, cookie)) as Channels;
      return body.channels.find((c) => c.id === channel)?.unread;
    };
    const read = (cookie: string, id: string) =>
      call(`/api/workspaces/${ws}/channels/${channel}/read`, cookie, {
        method: "POST",
        json: { message_id: id },
      });
    const mine = await say(wren.cookie, "is the staging key rotated?");
    const other = await say(wren.cookie, "and is the door code the old one?");
    for (const cookie of [wren.cookie, robin.cookie]) await read(cookie, other.body.id);
    expect(await unread(wren.cookie)).toBe(0);

    // Answered twice, in two threads: Wren's both, and Robin's own words are never Robin's unread.
    const first = await say(robin.cookie, "yes, this morning", mine.body.id);
    const second = await say(robin.cookie, "it is", other.body.id);
    expect(await unread(wren.cookie)).toBe(2);
    expect(await unread(robin.cookie)).toBe(0);

    // One of the threads is read, and the other still waits: a newer reply says nothing about it.
    expect((await read(wren.cookie, second.body.id)).status).toBe(204);
    expect(await unread(wren.cookie)).toBe(1);
    await read(wren.cookie, first.body.id);
    expect(await unread(wren.cookie)).toBe(0);

    // Robin is in the thread now, so what Wren answers there is for Robin too.
    await say(wren.cookie, "good", mine.body.id);
    expect(await unread(robin.cookie)).toBe(1);
    // Reading the channel to its end reads what came in its threads, and going back unreads nothing.
    await read(robin.cookie, other.body.id);
    expect(await unread(robin.cookie)).toBe(0);
    await read(robin.cookie, mine.body.id);
    expect(await unread(robin.cookie)).toBe(0);
  });

  test("a reply that is also sent to the channel is one message in both", async () => {
    const root = await say(wren.cookie, "lunch?");
    const said = (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, robin.cookie, {
      method: "POST",
      json: { text: "one o'clock, everybody", thread_root_id: root.body.id, in_channel: true },
    })) as { status: number; body: MessageBody & { in_channel: boolean } };
    expect(said.body).toMatchObject({ thread_root_id: root.body.id, in_channel: true });
    const flow = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      wren.cookie,
    )) as Listing;
    expect(flow.body.messages.slice(-2).map((row) => row.id)).toEqual([root.body.id, said.body.id]);
    const thread = (await call(
      `/api/workspaces/${ws}/messages/${root.body.id}/thread`,
      wren.cookie,
    )) as Listing;
    expect(thread.body.messages.map((row) => row.id)).toEqual([root.body.id, said.body.id]);
  });

  test("deleting is the author's, or an admin's", async () => {
    const mine = await say(robin.cookie, "never mind");
    const byAuthor = await call(`/api/workspaces/${ws}/messages/${mine.body.id}`, robin.cookie, {
      method: "DELETE",
    });
    expect(byAuthor.status).toBe(204);
    const flow = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages?limit=200`,
      robin.cookie,
    )) as Listing;
    const gone = flow.body.messages.find((m) => m.id === mine.body.id);
    expect(gone?.deleted_at).not.toBeNull();
    expect(gone?.blocks).toEqual([]);

    // Robin is a member, so somebody else's message is not theirs to take down; Wren owns the
    // workspace, so it is.
    const theirs = await say(wren.cookie, "still here");
    const refused = await call(`/api/workspaces/${ws}/messages/${theirs.body.id}`, robin.cookie, {
      method: "DELETE",
    });
    expect(refused.status).toBe(403);
    const moderated = await call(`/api/workspaces/${ws}/messages/${theirs.body.id}`, wren.cookie, {
      method: "DELETE",
    });
    expect(moderated.status).toBe(204);
  });

  test("bookmarks are this workspace's, in channels you can still open (A-rt-04, A-co-06)", async () => {
    const room = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "private", name: "finance", members: [robin.id] },
    })) as { status: number; body: { id: string } };
    expect(room.status).toBe(201);
    const said = (await call(
      `/api/workspaces/${ws}/channels/${room.body.id}/messages`,
      wren.cookie,
      {
        method: "POST",
        json: { text: "the quarter's numbers" },
      },
    )) as { status: number; body: MessageBody };
    expect(said.status).toBe(201);
    await call(`/api/workspaces/${ws}/messages/${said.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { bookmarked: true },
    });
    const saved = (await call(`/api/workspaces/${ws}/bookmarks`, robin.cookie)) as Listing;
    expect(saved.body.messages.map((m) => m.id)).toContain(said.body.id);

    // Taken out of the channel, Robin's bookmark no longer opens it.
    const removed = await call(
      `/api/workspaces/${ws}/channels/${room.body.id}/members/${robin.id}`,
      wren.cookie,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(204);
    const after = (await call(`/api/workspaces/${ws}/bookmarks`, robin.cookie)) as Listing;
    expect(after.body.messages.map((m) => m.id)).not.toContain(said.body.id);
    // The public one saved earlier is still there.
    expect(after.body.messages.length).toBeGreaterThan(0);

    // The list is a page: newest first, as long as asked, and `before` turns it.
    const another = await say(wren.cookie, "worth keeping too");
    await call(`/api/workspaces/${ws}/messages/${another.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { bookmarked: true },
    });
    const all = (await call(`/api/workspaces/${ws}/bookmarks`, robin.cookie)) as Listing;
    expect(all.body.messages.length).toBeGreaterThanOrEqual(2);
    const one = (await call(`/api/workspaces/${ws}/bookmarks?limit=1`, robin.cookie)) as Listing;
    expect(one.body.messages.map((m) => m.id)).toEqual([another.body.id]);
    const next = (await call(
      `/api/workspaces/${ws}/bookmarks?limit=1&before=${another.body.id}`,
      robin.cookie,
    )) as Listing;
    expect(next.body.messages.map((m) => m.id)).toEqual([all.body.messages[1]?.id ?? ""]);

    // Another workspace's path lists that workspace's bookmarks, which here is none.
    const elsewhere = (await call("/api/workspaces", robin.cookie, {
      method: "POST",
      json: { name: "Robin's Own" },
    })) as { body: { id: string } };
    const theirs = (await call(
      `/api/workspaces/${elsewhere.body.id}/bookmarks`,
      robin.cookie,
    )) as Listing;
    expect(theirs.status).toBe(200);
    expect(theirs.body.messages).toEqual([]);
  });

  test("a deleted message keeps no history, and nothing writes it back (X-data-15)", async () => {
    const posted = await say(wren.cookie, "the key is k-1234");
    await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
      method: "PATCH",
      json: { text: "the key is in the vault" },
    });
    const gone = await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);

    const history = (await call(
      `/api/workspaces/${ws}/messages/${posted.body.id}/edits`,
      robin.cookie,
    )) as { status: number; body: { edits: unknown[] } };
    expect(history.status).toBe(200);
    expect(history.body.edits).toEqual([]);
    const kept = await booted.db.db
      .select()
      .from(schema.messageEdits)
      .where(eq(schema.messageEdits.messageId, posted.body.id));
    expect(kept).toHaveLength(0);

    // A rewrite that was already on its way — a bot's stream, a card moving — finds nothing to
    // write into, and says so rather than putting the words back.
    const row = await getMessage(booted.db.db, posted.body.id);
    if (!row) throw new Error("no row");
    const stale: Message = { ...row, deletedAt: null };
    const rewritten = await updateMessageBlocks(
      booted.db.db,
      stale,
      [{ type: "text", text: "the key is k-1234" }],
      { type: "bot", id: wren.id, history: false },
    );
    expect(rewritten).toBeNull();
    expect((await getMessage(booted.db.db, posted.body.id))?.blocks).toEqual([]);
  });

  test("two deletes of one reply take one off the count, and say so once (X-data-26)", async () => {
    const deps = { db: booted.db, bus: booted.bus };
    const room = await getChannel(booted.db.db, channel);
    if (!room) throw new Error("no channel");
    const root = await say(wren.cookie, "roll call");
    const first = await say(robin.cookie, "here", root.body.id);
    await say(wren.cookie, "here too", root.body.id);
    const snapshot = await getMessage(booted.db.db, first.body.id);
    if (!snapshot) throw new Error("no reply");

    const told: string[] = [];
    const stop = booted.bus.subscribe("message.deleted", (event) => {
      told.push(event.payload.messageId);
    });
    // The author and a moderator, both holding the copy they read before either delete landed.
    const byRobin: ActorContext = { actor: { type: "user", id: robin.id }, meta: {} };
    const byWren: ActorContext = { actor: { type: "user", id: wren.id }, meta: {} };
    await remove(deps, {
      channel: room,
      message: snapshot,
      userId: robin.id,
      canModerate: false,
      by: byRobin,
    });
    await remove(deps, {
      channel: room,
      message: snapshot,
      userId: wren.id,
      canModerate: true,
      by: byWren,
    });
    stop();
    expect((await getMessage(booted.db.db, root.body.id))?.replyCount).toBe(1);
    expect(told.filter((id) => id === first.body.id)).toHaveLength(1);
  });

  test("a message with a NUL or half an emoji in it is posted, not a 500", async () => {
    const posted = await say(wren.cookie, "cut here \ud83d and \u0000 there");
    expect(posted.status).toBe(201);
    const stored = await getMessage(booted.db.db, posted.body.id);
    expect(stored?.blocks[0]).toMatchObject({ text: "cut here \ufffd and \ufffd there" });
  });

  test("so is one in blocks, and an edit", async () => {
    const at = `/api/workspaces/${ws}`;
    const blocks = [{ type: "code", code: "GIF89a\u0000" }];
    const posted = await call(`${at}/channels/${channel}/messages`, wren.cookie, {
      method: "POST",
      json: { blocks },
    });
    expect(posted.status).toBe(201);
    const { id } = posted.body as { id: string };
    const edited = await call(`${at}/messages/${id}`, wren.cookie, {
      method: "PATCH",
      json: { text: "PNG\u0000" },
    });
    expect(edited.status).toBe(200);
    expect((await getMessage(booted.db.db, id))?.blocks[0]).toMatchObject({ text: "PNG\ufffd" });
  });

  test("a message has one size, as text and as blocks, when it is posted and when it is edited", async () => {
    const send = (json: unknown, path = `channels/${channel}/messages`, method = "POST") =>
      call(`/api/workspaces/${ws}/${path}`, wren.cookie, { method, json });
    const most = "x".repeat(100_000);
    const long = `${most}y`;
    const posted = await send({ blocks: [{ type: "text", text: most }] });
    expect(posted.status).toBe(201);
    const { id } = posted.body as { id: string };
    // Text, code, a card's output or its arguments: it is what everybody downloads that counts.
    const too = [
      [{ type: "text", text: long }],
      [
        { type: "text", text: most },
        { type: "code", code: "y" },
      ],
      [{ type: "tool_card", tool: "sh", output: long }],
      [{ type: "tool_card", tool: "sh", args: { lines: most.split("") } }],
      [{ type: "select", id: "s", action: "a", options: [{ label: long, value: "1" }] }],
      [{ type: "progress", id: long, value: 1 }],
    ];
    for (const blocks of too) {
      const refused = await send({ blocks });
      expect(refused.status).toBe(422);
      expect(refused.text).toContain("100000 characters");
      expect((await send({ blocks }, `messages/${id}`, "PATCH")).status).toBe(422);
    }
    expect((await send({ text: long })).status).toBe(422);
    await send({}, `messages/${id}`, "DELETE");
  });

  test("a bot that has more to say than a message holds says as much as fits, and that it was cut", () => {
    const short = "y".repeat(100_000);
    expect(cutToMessage(short)).toBe(short);
    const cut = cutToMessage(`${short}z`);
    expect(cut).toHaveLength(100_000);
    expect(cut).toEndWith("(cut here: a message has at most 100,000 characters)");
  });

  test("two edits from one stale copy keep every version (X-data-26)", async () => {
    const deps = { db: booted.db, bus: booted.bus };
    const room = await getChannel(booted.db.db, channel);
    if (!room) throw new Error("no channel");
    const posted = await say(wren.cookie, "version one");
    const snapshot = await getMessage(booted.db.db, posted.body.id);
    if (!snapshot) throw new Error("no message");
    const by: ActorContext = { actor: { type: "user", id: wren.id }, meta: {} };
    for (const text of ["version two", "version three"]) {
      await edit(deps, {
        channel: room,
        message: snapshot,
        userId: wren.id,
        blocks: [{ type: "text", text }],
        by,
      });
    }
    const history = (await call(
      `/api/workspaces/${ws}/messages/${posted.body.id}/edits`,
      wren.cookie,
    )) as { body: { edits: { blocks: { text?: string }[] }[] } };
    expect(history.body.edits.map((one) => one.blocks[0]?.text).sort()).toEqual([
      "version one",
      "version two",
    ]);
  });

  test("editing a message does not name anybody twice (X-data-25, A-sm-27)", async () => {
    const mentions = async () => {
      const listed = (await call(`/api/workspaces/${ws}/channels`, robin.cookie)) as Channels;
      return listed.body.channels.find((c) => c.id === channel)?.mentions ?? -1;
    };
    const before = await mentions();
    const posted = await say(wren.cookie, `<@${robin.handle}> can you look`);
    expect(await mentions()).toBe(before + 1);
    for (const text of [
      `<@${robin.handle}> can you look at this`,
      `<@${robin.handle}> could you look at this`,
    ]) {
      const edited = await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
        method: "PATCH",
        json: { text },
      });
      expect(edited.status).toBe(200);
    }
    expect(await mentions()).toBe(before + 1);
  });

  const weight = async (cookie: string) => {
    const listed = (await call(`/api/workspaces/${ws}/channels`, cookie)) as Channels;
    const row = listed.body.channels.find((c) => c.id === channel);
    return { unread: row?.unread ?? -1, mentions: row?.mentions ?? -1 };
  };
  const read = async (cookie: string, messageId: string) => {
    const path = `/api/workspaces/${ws}/channels/${channel}/read`;
    const marked = await call(path, cookie, { method: "POST", json: { message_id: messageId } });
    expect(marked.status).toBe(204);
  };

  test("a mention counts for as long as it is there and unread, and no longer", async () => {
    const start = await say(wren.cookie, "from here on");
    await read(robin.cookie, start.body.id);
    expect(await weight(robin.cookie)).toEqual({ unread: 0, mentions: 0 });

    // Taken down unread: there is nothing on the other side of the badge any more.
    const slip = await say(wren.cookie, `<@${robin.handle}> never mind`);
    expect(await weight(robin.cookie)).toEqual({ unread: 1, mentions: 1 });
    await call(`/api/workspaces/${ws}/messages/${slip.body.id}`, wren.cookie, { method: "DELETE" });
    expect(await weight(robin.cookie)).toEqual({ unread: 0, mentions: 0 });

    // Reading what came before a mention is not reading the mention, and neither is reading late.
    const before = await say(wren.cookie, "one");
    const named = await say(wren.cookie, `two, <@${robin.handle}>`);
    await read(robin.cookie, before.body.id);
    expect(await weight(robin.cookie)).toEqual({ unread: 1, mentions: 1 });
    await read(robin.cookie, start.body.id);
    expect(await weight(robin.cookie)).toEqual({ unread: 1, mentions: 1 });
    // An edit that names nobody any more names nobody any more, and says so to whom it had named.
    const path = `/api/workspaces/${ws}/messages/${named.body.id}`;
    const said: { named?: string[]; unnamed?: string[] }[] = [];
    const off = booted.bus.subscribe("message.updated", ({ payload }) => {
      said.push({ named: payload.named, unnamed: payload.unnamed });
    });
    await call(path, wren.cookie, { method: "PATCH", json: { text: "two" } });
    expect(await weight(robin.cookie)).toEqual({ unread: 1, mentions: 0 });
    await call(path, wren.cookie, { method: "PATCH", json: { text: `two <@${robin.handle}>` } });
    expect(await weight(robin.cookie)).toEqual({ unread: 1, mentions: 1 });
    await call(path, wren.cookie, { method: "PATCH", json: { text: `2 <@${robin.handle}>` } });
    off();
    expect(said).toEqual([{ unnamed: [robin.id] }, { named: [robin.id] }, {}]);

    // In a thread, it has been read when the thread has.
    await read(robin.cookie, named.body.id);
    const reply = await say(wren.cookie, `and three <@${robin.handle}>`, named.body.id);
    expect((await weight(robin.cookie)).mentions).toBe(1);
    await read(robin.cookie, reply.body.id);
    expect((await weight(robin.cookie)).mentions).toBe(0);
  });

  test("a read that comes late changes nothing, and nobody is told of it", async () => {
    const one = await say(wren.cookie, "older");
    const two = await say(wren.cookie, "newer");
    let told = 0;
    const off = booted.bus.subscribe("read_state.updated", () => {
      told += 1;
    });
    await read(robin.cookie, two.body.id);
    await read(robin.cookie, one.body.id);
    await read(robin.cookie, two.body.id);
    off();
    expect(await weight(robin.cookie)).toEqual({ unread: 0, mentions: 0 });
    expect(told).toBe(1);
  });

  test("an archived channel is a record: no edits, and only a moderator takes one down (A-sm-28)", async () => {
    const room = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "public", name: "incident" },
    })) as { body: { id: string } };
    await call(`/api/workspaces/${ws}/channels/${room.body.id}/members`, robin.cookie, {
      method: "POST",
      json: {},
    });
    const post = (text: string) =>
      call(`/api/workspaces/${ws}/channels/${room.body.id}/messages`, robin.cookie, {
        method: "POST",
        json: { text },
      }) as Promise<{ status: number; body: MessageBody }>;
    const first = await post("the database is down");
    const second = await post("it is back");
    const archived = await call(`/api/workspaces/${ws}/channels/${room.body.id}`, wren.cookie, {
      method: "PATCH",
      json: { archived: true },
    });
    expect(archived.status).toBe(200);

    const rewrite = await call(`/api/workspaces/${ws}/messages/${first.body.id}`, robin.cookie, {
      method: "PATCH",
      json: { text: "nothing happened" },
    });
    expect(rewrite.status).toBe(409);
    const takeDown = await call(`/api/workspaces/${ws}/messages/${first.body.id}`, robin.cookie, {
      method: "DELETE",
    });
    expect(takeDown.status).toBe(409);
    const moderated = await call(`/api/workspaces/${ws}/messages/${second.body.id}`, wren.cookie, {
      method: "DELETE",
    });
    expect(moderated.status).toBe(204);
  });

  test("a card Perch vouches for is Perch's to post (A-wr-06)", async () => {
    const raceId = crypto.randomUUID();
    const forged = await call(`/api/workspaces/${ws}/channels/${channel}/messages`, wren.cookie, {
      method: "POST",
      json: { blocks: [{ type: "race_card", raceId, state: "running", entrants: [] }] },
    });
    expect(forged.status).toBe(422);
    const posted = await say(wren.cookie, "an ordinary line");
    const rewritten = await call(`/api/workspaces/${ws}/messages/${posted.body.id}`, wren.cookie, {
      method: "PATCH",
      json: {
        blocks: [
          { type: "session_card", sessionId: crypto.randomUUID(), url: "https://elsewhere.test" },
        ],
      },
    });
    expect(rewritten.status).toBe(422);

    // Each of these is a well-formed block — the schema takes it — and is refused for what it is.
    const id = crypto.randomUUID();
    const cards: Record<string, unknown>[] = [
      { type: "diff_card", sessionId: id },
      { type: "session_card", sessionId: id },
      { type: "webhook_card", provider: "github", event: "push", title: "3 commits" },
      {
        type: "deploy_card",
        provider: "vercel",
        deploymentId: "dpl_1",
        target: "preview",
        state: "ready",
      },
      { type: "race_card", raceId: id, state: "running", entrants: [] },
      { type: "preflight_card", state: "passed", verdict: "warn", rows: [] },
      { type: "background_card", sessionId: id, state: "running", prompt: "tidy up" },
      { type: "queue_card", branch: "fix", base: "main", state: "waiting", position: 1 },
      { type: "plan_card", steps: [] },
    ];
    for (const card of cards) {
      expect(messageBlocksSchema.safeParse([card]).success).toBe(true);
      expect(() => parseBlocks([card])).toThrow();
    }
    // What a person or a bot composes is still theirs to send.
    expect(
      parseBlocks([
        { type: "text", text: "Ship it?" },
        { type: "code", code: "bun test" },
        { type: "approve_deny", id: "ship", text: "Ship?", action: "ship" },
        { type: "progress", value: 0.5 },
      ]),
    ).toHaveLength(4);
  });
});

describe("a channel nobody has written in for a long time", () => {
  test("is opened by reading its own messages, not everybody's since", async () => {
    const { db } = booted.db;
    const [workspace] = await db
      .insert(schema.workspaces)
      .values({ slug: "busy", name: "Busy" })
      .returning();
    const [quiet, busy] = await db
      .insert(schema.channels)
      .values(
        ["quiet", "busy"].map((name) => ({
          workspaceId: workspace?.id ?? "",
          type: "public" as const,
          name,
        })),
      )
      .returning();
    // Ids in the order things were said, as UUIDv7 are: the quiet channel's are the oldest.
    const fill = (channelId: string | undefined, from: number, to: number) =>
      db.execute(sql`
        insert into messages (id, workspace_id, channel_id, author_type, author_id)
        select ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
               ${workspace?.id ?? ""}, ${channelId ?? ""}, 'system', gen_random_uuid()
        from generate_series(${from}::int, ${to}::int) n`);
    await fill(quiet?.id, 1, 2_000);
    await fill(busy?.id, 2_001, 20_000);
    await db.execute(sql`analyze messages`);
    const plan = await planOf(db, messagePage(db, quiet?.id ?? ""));
    const scan = plan.find((step) => step["Relation Name"] === "messages");
    expect(scan?.["Index Name"]).toBe("messages_channel_id_idx");
    expect(String(scan?.["Index Cond"])).toContain("channel_id");
    expect(Number(scan?.["Rows Removed by Filter"] ?? 0)).toBeLessThanOrEqual(50);
    expect(plan.map((step) => step["Node Type"])).not.toContain("Sort");
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, workspace?.id ?? ""));
  }, 60_000);
});
