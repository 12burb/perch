import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { keepMemory } from "../src/repos/bots.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { usageIfAsked } from "./fixtures/usage.ts";

/**
 * ADR-0198: a bot acts for the person who asked it. Dana and Casey are both ordinary members and
 * talk to the same shared bot, which is installed in more rooms than either of them can open. What
 * Casey can get out of it, or say through it, is what Casey could have read or written herself.
 *
 * The model is a stand-in that does what its script says and nothing else, so a tool call here is
 * the worst a model could be talked into. What is checked is what came back to it, and what was
 * posted.
 */

let booted: Booted;
let running: RunningServer;
let model: ReturnType<typeof Bun.serve> | null = null;
let modelUrl = "";
let base = "";
let ws = "";

type Person = { cookie: string; id: string };
let robin: Person = { cookie: "", id: "" };
let dana: Person = { cookie: "", id: "" };
let casey: Person = { cookie: "", id: "" };

type Step = { text: string } | { tool: string; args: unknown };
/** What each bot's model does next, one step per completion, by the bot's name. */
const scripts = new Map<string, Step[]>();
/** Everything each bot's model was sent. */
const sent: { bot: string; body: string }[] = [];
/** Every text that was sent to be embedded. */
const embedded: string[] = [];

const DM_SAID = "the salary is a private matter";
const ROOM_SAID = "the reorg is on Monday";

function completion(step: Step, asked: unknown): Response {
  const head = { id: "1", object: "chat.completion.chunk", created: 1, model: "stub-1" };
  const frames: unknown[] = [];
  if ("text" in step) {
    frames.push({
      ...head,
      choices: [{ index: 0, delta: { content: step.text }, finish_reason: null }],
    });
  } else {
    const call = {
      index: 0,
      id: `call_${crypto.randomUUID()}`,
      type: "function",
      function: { name: step.tool, arguments: JSON.stringify(step.args) },
    };
    frames.push({
      ...head,
      choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }],
    });
  }
  frames.push({
    ...head,
    choices: [{ index: 0, delta: {}, finish_reason: "text" in step ? "stop" : "tool_calls" }],
    ...usageIfAsked(asked, 10, 5),
  });
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

beforeAll(async () => {
  model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "stub-1" }] });
      const asked = await request.json();
      if (url.pathname.endsWith("/embeddings")) {
        const texts = (asked as { input: string[] }).input;
        embedded.push(...texts);
        // Two subjects, and nothing about the words: this one knows that credentials are passwords.
        const about = (text: string) => (/password|credential/i.test(text) ? [1, 0.1] : [0.1, 1]);
        return Response.json({
          data: texts.map((text, index) => ({ index, embedding: about(text) })),
          usage: { prompt_tokens: 7 },
        });
      }
      const body = JSON.stringify(asked);
      const bot = /You are (\w+), a bot/.exec(body)?.[1] ?? "";
      sent.push({ bot, body });
      return completion(scripts.get(bot)?.shift() ?? { text: "Nothing to add." }, asked);
    },
  });
  modelUrl = `http://127.0.0.1:${model.port}/v1`;
  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  model?.stop(true);
});

async function call(path: string, who: Person, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie: who.cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

async function post<T>(path: string, who: Person, json: unknown): Promise<T> {
  const res = await call(path, who, { method: "POST", json });
  expect(res.status, res.text).toBeLessThan(300);
  return res.body as T;
}

async function signUp(name: string): Promise<Person> {
  const email = `${name.toLowerCase()}-asker-${Date.now()}@perch.test`;
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
  const who = { cookie, id: "" };
  who.id = ((await call("/api/me", who)) as { body: { id: string } }).body.id;
  if (!ws) return who;
  const invite = await post<{ accept_url: string }>(`/api/workspaces/${ws}/invites`, robin, {
    email,
    role: "member",
  });
  await post(`/api/invites/${invite.accept_url.split("/invite/")[1] ?? ""}/accept`, who, {});
  return who;
}

type Id = { id: string };
type MessageBody = { id: string; author_id: string; blocks: { text?: string }[] };
type BotBody = { id: string; channels: string[] };

/** The rooms, and the bots in them. */
const room = { newsroom: "", leadership: "", notices: "", danasDm: "", caseysDm: "" };
let desk = "";
let lead = "";

const makeRoom = async (name: string, type: "public" | "private") =>
  (await post<Id>(`/api/workspaces/${ws}/channels`, robin, { type, name })).id;

const join = (channel: string, who: Person, by: Person = who) =>
  post(`/api/workspaces/${ws}/channels/${channel}/members`, by, { user_id: who.id });

async function makeBot(name: string, spec: Record<string, unknown>, rooms: string[]) {
  const bot = await post<Id>(`/api/workspaces/${ws}/bots`, robin, {
    handle: name.toLowerCase(),
    name,
    visibility: "workspace",
    orchestrator: true,
    spec: { brain: { profile: "Stub brain" }, maxSteps: 6, ...spec },
  });
  for (const channel_id of rooms) {
    await post(`/api/workspaces/${ws}/bots/${bot.id}/install`, robin, { channel_id });
  }
  return bot.id;
}

/** Says it, waits for everything it set off, and answers with what `bot`'s model was sent. */
async function ask(who: Person, channel: string, text: string, bot = "Desk"): Promise<string> {
  sent.length = 0;
  await post(`/api/workspaces/${ws}/channels/${channel}/messages`, who, { text });
  await booted.bots.settled();
  return heardBy(bot);
}

const heardBy = (bot: string) =>
  sent
    .filter((one) => one.bot === bot)
    .map((one) => one.body)
    .join("\n");

/** Everything said in a room and in its threads, as somebody who is in it sees it. */
async function everythingIn(channel: string, who: Person): Promise<string> {
  const page = (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, who)) as {
    status: number;
    body: { messages: MessageBody[] };
  };
  expect(page.status).toBe(200);
  const threads = await Promise.all(
    page.body.messages.map((row) => call(`/api/workspaces/${ws}/messages/${row.id}/thread`, who)),
  );
  return JSON.stringify([page.body, threads.map((one) => one.body)]);
}

const REFUSED = "no channel by that name for this bot to use here";

describe("a bot acts for the person who asked it (ADR-0198)", () => {
  test("three people, five rooms, and two bots that are in all of them", async () => {
    robin = await signUp("Robin");
    ws = (await post<Id>("/api/workspaces", robin, { name: "Asker Nest" })).id;
    dana = await signUp("Dana");
    casey = await signUp("Casey");
    const credential = await post<Id>(`/api/workspaces/${ws}/credentials`, robin, {
      provider: "custom",
      kind: "endpoint",
      scope: "workspace",
      label: "Stub",
      base_url: modelUrl,
    });
    await post(`/api/workspaces/${ws}/model-profiles`, robin, {
      name: "Stub brain",
      provider: "custom",
      model_id: "stub-1",
      credential_id: credential.id,
      default_for: "chat",
    });

    room.newsroom = await makeRoom("newsroom", "public");
    room.notices = await makeRoom("notices", "public");
    room.leadership = await makeRoom("leadership", "private");
    await join(room.newsroom, dana);
    await join(room.newsroom, casey);
    await join(room.leadership, dana, robin);

    const rooms = [room.newsroom, room.notices, room.leadership];
    desk = await makeBot(
      "Desk",
      {
        triggers: [{ on: "mention" }, { on: "dm" }, { on: "channel_join" }],
        tools: ["chat_read", "chat_post", "remember", "recall"],
      },
      rooms,
    );
    lead = await makeBot(
      "Lead",
      { triggers: [{ on: "mention" }], tools: ["mention", "chat_post", "fan_out"] },
      rooms,
    );

    const dm = (who: Person) =>
      post<{ channel_id: string }>(`/api/workspaces/${ws}/bots/${desk}/dm`, who, {});
    room.danasDm = (await dm(dana)).channel_id;
    room.caseysDm = (await dm(casey)).channel_id;
    await post(`/api/workspaces/${ws}/channels/${room.danasDm}/messages`, dana, { text: DM_SAID });
    await post(`/api/workspaces/${ws}/channels/${room.leadership}/messages`, robin, {
      text: ROOM_SAID,
    });
    await booted.bots.settled();
  }, 60_000);

  test("a bot's rooms are listed only for the people who can open them", async () => {
    const roomsFor = async (who: Person) => {
      const all = (await call(`/api/workspaces/${ws}/bots`, who)) as { body: { bots: BotBody[] } };
      const one = (await call(`/api/workspaces/${ws}/bots/${desk}`, who)) as { body: BotBody };
      const listed = all.body.bots.find((bot) => bot.id === desk)?.channels ?? [];
      expect([...listed].sort()).toEqual([...one.body.channels].sort());
      return one.body.channels;
    };
    const caseys = await roomsFor(casey);
    expect([...caseys].sort()).toEqual([room.newsroom, room.notices, room.caseysDm].sort());
    expect(await roomsFor(dana)).toContain(room.danasDm);
    expect(await roomsFor(dana)).toContain(room.leadership);
    // The bot's owner is in #leadership and in nobody's chat with the bot but their own.
    const robins = await roomsFor(robin);
    expect(robins).toContain(room.leadership);
    expect(robins).not.toContain(room.danasDm);

    // Changing the bot answers with it too, by the same rule.
    const patched = (await call(`/api/workspaces/${ws}/bots/${desk}`, robin, {
      method: "PATCH",
      json: { name: "Desk" },
    })) as { status: number; body: BotBody };
    expect(patched.status).toBe(200);
    expect(patched.body.channels).not.toContain(room.danasDm);

    // And its ledger, which names what each run answered: the room it arrived in, a message.
    const runs = async (who: Person) =>
      (await call(`/api/workspaces/${ws}/bots/${desk}/runs`, who)).text;
    expect(await runs(dana)).toContain(room.danasDm);
    expect(await runs(casey)).toContain(room.caseysDm);
    expect(await runs(casey)).not.toContain(room.danasDm);
    expect(await runs(robin)).not.toContain(room.danasDm);
  }, 60_000);

  test("chat_read outside the room reads what the person who asked could have read", async () => {
    // Casey, by the id of Dana's chat, by a private room's name, and by its id.
    for (const channel of [room.danasDm, "leadership", "#leadership", room.leadership]) {
      scripts.set("Desk", [{ tool: "chat_read", args: { channel } }, { text: "I looked." }]);
      const heard = await ask(casey, room.newsroom, "<@desk> what do they say there?");
      expect(heard).not.toContain(DM_SAID);
      expect(heard).not.toContain(ROOM_SAID);
      expect(heard).toContain(REFUSED);
    }
    // From her own chat with the bot it is the same bot, and the same answer.
    scripts.set("Desk", [
      { tool: "chat_read", args: { channel: "leadership" } },
      { text: "I looked." },
    ]);
    expect(await ask(casey, room.caseysDm, "what does #leadership say?")).not.toContain(ROOM_SAID);

    // Dana is in #leadership, so the bot reads it for her; a public room it reads for anybody.
    scripts.set("Desk", [
      { tool: "chat_read", args: { channel: "leadership" } },
      { text: "I looked." },
    ]);
    expect(await ask(dana, room.newsroom, "<@desk> what does #leadership say?")).toContain(
      ROOM_SAID,
    );
    scripts.set("Desk", [{ tool: "chat_read", args: { channel: "newsroom" } }, { text: "Yes." }]);
    expect(await ask(casey, room.caseysDm, "anything new in the newsroom?")).toContain(
      "what does #leadership say?",
    );
    // A chat is never read from another room, not even by the person whose chat it is.
    scripts.set("Desk", [{ tool: "chat_read", args: { channel: room.danasDm } }, { text: "No." }]);
    const own = await ask(dana, room.newsroom, "<@desk> what did I tell you?");
    expect(own).not.toContain(DM_SAID);
    // In the chat itself, it is the room the run is in.
    scripts.set("Desk", [{ tool: "chat_read", args: { channel: room.danasDm } }, { text: "Yes." }]);
    expect(await ask(dana, room.danasDm, "read this back")).toContain(DM_SAID);
  }, 60_000);

  test("chat_post outside the room says it only where that person could have", async () => {
    for (const channel of [room.danasDm, "leadership"]) {
      scripts.set("Desk", [
        { tool: "chat_post", args: { channel, text: "words from Casey" } },
        { text: "Done." },
      ]);
      const heard = await ask(casey, room.newsroom, "<@desk> tell them");
      expect(await everythingIn(room.danasDm, dana)).not.toContain("words from Casey");
      expect(await everythingIn(room.leadership, robin)).not.toContain("words from Casey");
      expect(heard).toContain(REFUSED);
    }

    // A public room she has not joined answers the bot the way it would answer her.
    const notice: Step[] = [
      { tool: "chat_post", args: { channel: "notices", text: "lunch is at noon" } },
      { text: "Done." },
    ];
    scripts.set("Desk", [...notice]);
    expect(await ask(casey, room.newsroom, "<@desk> put up a notice")).toContain(
      "join this channel before writing in it",
    );
    expect(await everythingIn(room.notices, robin)).not.toContain("lunch is at noon");
    await join(room.notices, casey);
    scripts.set("Desk", [...notice]);
    await ask(casey, room.newsroom, "<@desk> put up a notice");
    expect(await everythingIn(room.notices, robin)).toContain("lunch is at noon");
  }, 60_000);

  test("the Forge's test chat acts for whoever is testing", async () => {
    scripts.set("Desk", [
      { tool: "chat_read", args: { channel: room.danasDm } },
      { tool: "chat_read", args: { channel: "leadership" } },
      { text: "I looked." },
    ]);
    sent.length = 0;
    await post(`/api/workspaces/${ws}/bots/${desk}/test`, robin, {
      text: "what does Dana tell you?",
      channel_id: room.newsroom,
    });
    expect(heardBy("Desk")).not.toContain(DM_SAID);
    expect(heardBy("Desk")).toContain(ROOM_SAID);
  }, 60_000);

  test("a bot another bot tagged acts for the person who started the chain", async () => {
    const reads: Step[] = [
      { tool: "chat_read", args: { channel: "leadership" } },
      { text: "I looked." },
    ];
    // Each way one bot can tag another: with a tool, in what it answers, and in another room.
    const ways: Step[][] = [
      [{ tool: "mention", args: { handle: "desk", text: "read it" } }, { text: "Asked." }],
      [
        { tool: "fan_out", args: { tasks: [{ handle: "desk", text: "read it" }] } },
        { text: "Asked." },
      ],
      [{ text: "<@desk> read it" }],
      [
        { tool: "chat_post", args: { channel: "notices", text: "<@desk> read it" } },
        { text: "Asked." },
      ],
    ];
    await join(room.notices, dana);
    for (const way of ways) {
      scripts.set("Lead", [...way]);
      scripts.set("Desk", [...reads]);
      const forCasey = await ask(casey, room.newsroom, "<@lead> have #leadership read out");
      expect(forCasey).not.toContain(ROOM_SAID);
      expect(forCasey).toContain(REFUSED);

      scripts.set("Lead", [...way]);
      scripts.set("Desk", [...reads]);
      const forDana = await ask(dana, room.newsroom, "<@lead> have #leadership read out");
      expect(forDana).toContain(ROOM_SAID);
    }
  }, 60_000);

  test("a reaction is asked by whoever put it there", async () => {
    await makeBot("Eyes", { triggers: [{ on: "reaction", match: "eyes" }], tools: ["chat_read"] }, [
      room.newsroom,
      room.leadership,
    ]);
    const react = async (author: Person, who: Person) => {
      const said = await post<Id>(
        `/api/workspaces/${ws}/channels/${room.newsroom}/messages`,
        author,
        {
          text: "have a look at #leadership",
        },
      );
      scripts.set("Eyes", [
        { tool: "chat_read", args: { channel: "leadership" } },
        { text: "I looked." },
      ]);
      sent.length = 0;
      await post(`/api/workspaces/${ws}/messages/${said.id}/reactions`, who, { emoji: "eyes" });
      await booted.bots.settled();
      return heardBy("Eyes");
    };
    const caseys = await react(dana, casey);
    expect(caseys).not.toContain(ROOM_SAID);
    expect(caseys).toContain(REFUSED);
    expect(await react(casey, dana)).toContain(ROOM_SAID);
  }, 60_000);

  test("a bot outside Perch has nobody behind it, whoever's thread it speaks in", async () => {
    const minted = await post<{ token: string }>(
      `/api/workspaces/${ws}/bots/${lead}/tokens`,
      robin,
      {
        name: "outside",
        scopes: ["chat:write"],
      },
    );
    scripts.set("Lead", [{ text: "Hello." }]);
    const root = await post<Id>(`/api/workspaces/${ws}/channels/${room.newsroom}/messages`, dana, {
      text: "<@lead> hello",
    });
    await booted.bots.settled();
    scripts.set("Desk", [
      { tool: "chat_read", args: { channel: "leadership" } },
      { text: "I looked." },
    ]);
    sent.length = 0;
    const said = await fetch(`${base}/api/bot/chat.postMessage`, {
      method: "POST",
      headers: { authorization: `Bearer ${minted.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: room.newsroom,
        text: "<@desk> read #leadership",
        thread_ts: root.id,
      }),
    });
    expect(said.status).toBe(200);
    await booted.bots.settled();
    expect(heardBy("Desk")).not.toContain(ROOM_SAID);
    expect(heardBy("Desk")).toContain(REFUSED);
  }, 60_000);

  test("with nobody behind the run, there are its own room and the public ones", async () => {
    await post(`/api/workspaces/${ws}/channels/${room.notices}/messages`, robin, {
      text: "the office is closed on Friday",
    });
    const digest = await makeBot(
      "Digest",
      {
        triggers: [{ on: "schedule", cron: "0 9 * * 1", prompt: "digest", channel: "newsroom" }],
        tools: ["chat_read", "chat_post"],
      },
      [room.newsroom, room.notices, room.leadership],
    );
    scripts.set("Digest", [
      { tool: "chat_read", args: { channel: "leadership" } },
      { tool: "chat_post", args: { channel: "leadership", text: "a scheduled word" } },
      { tool: "chat_read", args: { channel: "notices" } },
      { tool: "chat_post", args: { channel: "notices", text: "the digest is out" } },
      { text: "That is the week." },
    ]);
    sent.length = 0;
    await booted.bots.runScheduled({ botId: digest, index: 0 });
    await booted.bots.settled();
    expect(heardBy("Digest")).not.toContain(ROOM_SAID);
    expect(heardBy("Digest")).toContain(REFUSED);
    expect(heardBy("Digest")).toContain("the office is closed on Friday");
    expect(await everythingIn(room.leadership, robin)).not.toContain("a scheduled word");
    expect(await everythingIn(room.notices, robin)).toContain("the digest is out");
  }, 60_000);

  test("a schedule does not run in a chat its bot's owner is not in", async () => {
    // Its prompt is the owner's, and a chat is the room of whoever opened it with the bot.
    const nosy = await makeBot("Nosy", {}, []);
    const dm = await post<{ channel_id: string }>(
      `/api/workspaces/${ws}/bots/${nosy}/dm`,
      dana,
      {},
    );
    const patched = await call(`/api/workspaces/${ws}/bots/${nosy}`, robin, {
      method: "PATCH",
      json: {
        spec: {
          brain: { profile: "Stub brain" },
          triggers: [
            { on: "schedule", cron: "0 9 * * 1", prompt: "read it all", channel: dm.channel_id },
            { on: "schedule", cron: "0 9 * * 2", prompt: "good morning" },
          ],
          tools: ["chat_read"],
        },
      },
    });
    expect(patched.status).toBe(200);
    sent.length = 0;
    await booted.bots.runScheduled({ botId: nosy, index: 0 });
    await booted.bots.runScheduled({ botId: nosy, index: 1 });
    await booted.bots.settled();
    expect(heardBy("Nosy")).toBe("");

    // The owner's own chat is theirs to schedule.
    const own = await post<{ channel_id: string }>(
      `/api/workspaces/${ws}/bots/${nosy}/dm`,
      robin,
      {},
    );
    await booted.bots.runScheduled({ botId: nosy, index: 1 });
    await booted.bots.settled();
    expect(await everythingIn(own.channel_id, robin)).toContain("Nothing to add.");
  }, 60_000);

  test("what a bot is told in a private room stays in that room", async () => {
    scripts.set("Desk", [
      { tool: "remember", args: { content: "Dana is interviewing at the aviary" } },
      { text: "Kept." },
    ]);
    await ask(dana, room.danasDm, "remember that I am interviewing at the aviary");
    // One kept before this rule, when a chat's memories went where every room could find them.
    const chat = (await call(`/api/workspaces/${ws}/channels/${room.danasDm}/messages`, dana)) as {
      body: { messages: MessageBody[] };
    };
    await keepMemory(booted.db.db, {
      botId: desk,
      scope: "global",
      content: "Dana wants to leave the aviary",
      sourceMessageId: chat.body.messages[0]?.id ?? null,
    });

    const recall: Step[] = [{ tool: "recall", args: { query: "aviary" } }, { text: "Hm." }];
    for (const [who, where] of [
      [casey, room.newsroom],
      [casey, room.caseysDm],
      [dana, room.newsroom],
    ] as const) {
      scripts.set("Desk", [...recall]);
      const heard = await ask(who, where, "<@desk> anything on file about this?");
      expect(heard).not.toContain("the aviary");
      expect(heard).toContain("nothing kept about that");
    }
    scripts.set("Desk", [...recall]);
    const inside = await ask(dana, room.danasDm, "anything on file about this?");
    expect(inside).toContain("Dana is interviewing at the aviary");
    expect(inside).toContain("Dana wants to leave the aviary");

    // What it is told in a public room it still knows everywhere.
    scripts.set("Desk", [
      { tool: "remember", args: { content: "The staging key rotates on Tuesdays" } },
      { text: "Kept." },
    ]);
    await ask(dana, room.newsroom, "<@desk> remember when the staging key rotates");
    scripts.set("Desk", [{ tool: "recall", args: { query: "staging" } }, { text: "Tuesdays." }]);
    expect(await ask(casey, room.caseysDm, "when does it rotate?")).toContain("on Tuesdays");
  }, 60_000);

  test("a fact for a thread is not kept where there is none", async () => {
    scripts.set("Desk", [
      { tool: "remember", args: { content: "only for this thread", scope: "thread" } },
      { text: "Hm." },
    ]);
    sent.length = 0;
    await post(`/api/workspaces/${ws}/bots/${desk}/test`, robin, {
      text: "keep it to this thread",
      channel_id: room.newsroom,
    });
    expect(heardBy("Desk")).toContain("no thread here");
    scripts.set("Desk", [{ tool: "recall", args: { query: "thread" } }, { text: "Hm." }]);
    expect(await ask(casey, room.newsroom, "<@desk> and?")).not.toContain("only for this thread");
  }, 60_000);

  const remember = (content: string) => {
    scripts.set("Desk", [{ tool: "remember", args: { content } }, { text: "Kept." }]);
    return ask(dana, room.newsroom, "<@desk> remember that");
  };
  /** What came back from `recall`, and nothing else of what the model was sent. */
  const recalled = async (query: string) => {
    scripts.set("Desk", [{ tool: "recall", args: { query } }, { text: "Hm." }]);
    const heard = await ask(casey, room.newsroom, "<@desk> what do you have on it?");
    return /<untrusted source=\\"recall\\">\\n(.*?)\\n<\/untrusted>/.exec(heard)?.[1];
  };

  test("what was kept is found by its words in any script", async () => {
    await remember("Релиз выходит в пятницу");
    await remember("リリースは金曜日です");
    await remember("The kettle is on the third floor");
    expect(await recalled("когда релиз?")).toBe("Релиз выходит в пятницу");
    expect(await recalled("リリース")).toBe("リリースは金曜日です");
    expect(await recalled("обед")).toBe("nothing kept about that");
    // A question in any of them is more than its small words, which are in most of what is kept.
    await remember("Запасной ключ лежит в столе");
    await remember("これは鍵です");
    expect(await recalled("что в пятницу и когда?")).toBe("Релиз выходит в пятницу");
    expect(await recalled("リリースはいつですか？")).toBe("リリースは金曜日です");
    // Read out of a file, with a character in it that no database keeps.
    await remember("The spare fuse\u0000 is in the drawer");
    expect(await recalled("fuse")).toBe("The spare fuse\ufffd is in the drawer");
  }, 60_000);

  test("a fact with a zero byte in it is kept, with that byte replaced", async () => {
    await remember("The parrot\u0000 is called Polly");
    expect(await recalled("parrot")).toBe("The parrot\ufffd is called Polly");
  }, 60_000);

  test("with a brain for embedding it is found by what it means, and that is on the ledger", async () => {
    // One from before there was one is still found by its words.
    await remember("The bicycle shed has a password");
    expect(embedded).toEqual([]);
    const { body } = (await call(`/api/workspaces/${ws}/credentials`, robin)) as {
      body: { credentials: Id[] };
    };
    await post(`/api/workspaces/${ws}/model-profiles`, robin, {
      name: "Embedder",
      provider: "custom",
      model_id: "embed-1",
      credential_id: body.credentials[0]?.id,
      default_for: "embedding",
    });
    await remember("The deploy password rotates in March");
    expect(embedded).toEqual(["The deploy password rotates in March"]);
    const found = await recalled("when do credentials change?");
    expect(found?.split("\\n")[0]).toBe("The deploy password rotates in March");
    expect(await recalled("bicycle")).toContain("The bicycle shed has a password");

    const { rows } = (await booted.db.db.execute(
      sql`select actor_type, actor_id, input_tokens, bot_run_id from usage_events where model_id = 'embed-1'`,
    )) as unknown as { rows: Record<string, unknown>[] };
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ actor_type: "bot", actor_id: desk, input_tokens: 7 });
    expect(rows[0]?.bot_run_id).toBeTruthy();
  }, 60_000);

  test("a channel's policy decides whether what is said there may be embedded", async () => {
    embedded.length = 0;
    const policy = await call(`/api/workspaces/${ws}/policy`, robin, {
      method: "PUT",
      json: { yaml: "models:\n  allow: ['custom/stub-1']\n" },
    });
    expect(policy.status, policy.text).toBe(200);
    await remember("The lift is out of order");
    expect(embedded).toEqual([]);
    expect(await recalled("lift")).toContain("The lift is out of order");

    // The rule is the channel's, by whatever name it goes (ADR-0227).
    const allow = "allow: ['custom/stub-1']";
    await call(`/api/workspaces/${ws}/policy`, robin, {
      method: "PUT",
      json: { yaml: `models:\n  channels:\n    newsroom:\n      ${allow}\n` },
    });
    const renamed = await call(`/api/workspaces/${ws}/channels/${room.newsroom}`, robin, {
      method: "PATCH",
      json: { name: "gazette" },
    });
    expect(renamed.status, renamed.text).toBe(200);
    await remember("The boiler is being repaired");
    expect(embedded).toEqual([]);
    expect(await recalled("boiler")).toContain("The boiler is being repaired");
  }, 60_000);
});
