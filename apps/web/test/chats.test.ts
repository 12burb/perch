import { describe, expect, test } from "bun:test";
import { botChats, inChat, openAtFirst, titleOf } from "../src/chat/chats.ts";
import type { ChannelRow } from "../src/lib/queries.ts";

/** Task 2.9: a chat with a bot is a DM of two, and it is named by what started it. */

const room = (over: Partial<ChannelRow> & { id: string }): ChannelRow => ({
  type: "dm",
  name: null,
  topic: null,
  project_id: null,
  archived: false,
  member: true,
  unread: 0,
  unread_thread_id: null,
  mentions: 0,
  member_count: 2,
  people: [],
  created_at: "2026-09-15T00:00:00.000Z",
  ...over,
});

describe("botChats", () => {
  test("a DM of two with a bot in it is that bot's chat", () => {
    const channels = [
      room({ id: "with-ada" }),
      room({ id: "with-a-person" }),
      room({ id: "a-room", type: "public", name: "general", member_count: 5 }),
      room({ id: "a-group", type: "group", member_count: 3 }),
    ];
    const chats = botChats([{ id: "ada", channels: ["with-ada", "a-room"] }], channels);
    expect(chats.get("ada")?.id).toBe("with-ada");
    expect(chats.size).toBe(1);
  });

  test("a room you have left, or one that was put away, is nobody's chat", () => {
    const bots = [{ id: "ada", channels: ["gone", "archived"] }];
    const channels = [
      room({ id: "gone", member: false }),
      room({ id: "archived", archived: true }),
    ];
    expect(botChats(bots, channels).size).toBe(0);
  });
});

describe("titleOf", () => {
  test("the first line, on one line, and short enough to read", () => {
    expect(titleOf("when are we\ndeploying?", "Untitled")).toBe("when are we deploying?");
    expect(titleOf("   ", "Untitled")).toBe("Untitled");
    const long = titleOf("x".repeat(80), "Untitled");
    expect(long).toHaveLength(48);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("inChat", () => {
  test("what is said in a chat, a file included, hangs off the chat's opening message", () => {
    expect(inChat({ rootId: "m1" })).toEqual({ thread_root_id: "m1" });
    expect(inChat({ rootId: null })).toEqual({});
    expect(inChat(undefined)).toEqual({});
  });
});

describe("openAtFirst", () => {
  test("the chat that is still waiting to be sent, or else the one started last", () => {
    const chats = [{ id: "m1" }, { id: "m2" }];
    expect(openAtFirst([], chats)).toEqual({ rootId: "m2", key: null });
    expect(openAtFirst([{ chat: "k1" }, { chat: "k2" }], chats)).toEqual({
      rootId: null,
      key: "k2",
    });
    // An answer that has not been read is what somebody came for.
    expect(openAtFirst([], chats, "m0")).toEqual({ rootId: "m0", key: null });
    expect(openAtFirst([{ chat: "k1" }], chats, "m0")).toEqual({ rootId: null, key: "k1" });
    // Nobody has said anything yet: a new one.
    expect(openAtFirst([], [])).toEqual({ rootId: null, key: null });
  });
});
