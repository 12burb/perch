import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { Announcer } from "../src/chat/announce.ts";
import { BotChat } from "../src/chat/bot-chat.tsx";
import { getOutbox, resetOutbox } from "../src/chat/sending.ts";
import { ChannelTranscript } from "../src/chat/transcript.tsx";
import { api, RequestFailed } from "../src/lib/api.ts";
import {
  type BotRow,
  channelMembersQuery,
  channelsQuery,
  type MessageRow,
  membersQuery,
  meQuery,
  modelProfilesQuery,
} from "../src/lib/queries.ts";
import { newQueryClient } from "../src/lib/query-client.ts";
import { resetSocket } from "../src/lib/ws.ts";
import {
  fire,
  focused,
  type MiniElement,
  type Mounted,
  mount,
  show,
  typeInto,
} from "./mini-dom.ts";

/**
 * An open channel, mounted over an api that keeps its messages in memory: how it reads them, what
 * it does when an event names one, when it says that they have been read, and what becomes of what
 * somebody says.
 */

const W = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const DANA = "33333333-3333-4333-8333-333333333333";
const ROBIN = "44444444-4444-4444-8444-444444444444";
const GROK = "55555555-5555-4555-8555-555555555555";

const START = Date.parse("2026-09-15T09:00:00.000Z");
/** The nth message there is: ids sort by when they were made, as the api's do. */
const idOf = (n: number) =>
  `01990000-${String(n).padStart(4, "0")}-7000-8000-${String(n).padStart(12, "0")}`;

type Asked = { method: string; path: string; query: Record<string, unknown>; body: unknown };

/** The api's side of one channel. */
class FakePerch {
  rows: MessageRow[] = [];
  asked: Asked[] = [];
  reads: string[] = [];
  /** What a thread's bots have asked of each other. */
  chain = { hops: [] as object[], cost_usd: 0, stopped: false, breaker: null };
  /** How long an answer takes, and what stands in the way of a post. */
  slow = 0;
  /** How many answers are still on their way. */
  out = 0;
  post: () => Promise<void> = async () => {};
  private count = 0;

  add(over: Partial<MessageRow> & { text?: string } = {}): MessageRow {
    this.count += 1;
    const { text = `message ${this.count}`, ...rest } = over;
    const row = {
      id: idOf(this.count),
      channel_id: C,
      thread_root_id: null,
      author_type: "user",
      author_id: ROBIN,
      author_name: "Robin",
      author_handle: "robin",
      blocks: [{ type: "text", text }],
      reply_count: 0,
      reactions: [],
      files: [],
      pinned: false,
      bookmarked: false,
      edited_at: null,
      deleted_at: null,
      created_at: new Date(START + this.count * 1000).toISOString(),
      ...rest,
    } as MessageRow;
    this.rows.push(row);
    const root = this.rows.find((one) => one.id === row.thread_root_id);
    if (root) this.change(root.id, { reply_count: root.reply_count + 1 });
    return row;
  }
  change(id: string, over: Partial<MessageRow>): MessageRow {
    this.rows = this.rows.map((row) => (row.id === id ? { ...row, ...over } : row));
    return this.find(over.id ?? id);
  }
  find(id: string): MessageRow {
    const row = this.rows.find((one) => one.id === id);
    if (!row) throw new Error(`no message ${id}`);
    return row;
  }
  /** How often this path was asked for, by what the query had in it. */
  times(method: string, end: string): Asked[] {
    return this.asked.filter((one) => one.method === method && one.path.endsWith(end));
  }

  answer = async (
    method: string,
    path: string,
    init: {
      params?: { path?: Record<string, string>; query?: Record<string, unknown> };
      body?: unknown;
    },
  ): Promise<unknown> => {
    const query = init.params?.query ?? {};
    const at = init.params?.path ?? {};
    this.asked.push({ method, path, query, body: init.body });
    if (path.endsWith("/channels/{channel}/read")) {
      this.reads.push((init.body as { message_id: string }).message_id);
      return undefined;
    }
    if (path.endsWith("/channels/{channel}/messages") && method === "POST") {
      const body = init.body as { text: string; thread_root_id?: string; client_id?: string };
      await this.post();
      const made = this.add({
        text: body.text,
        author_id: DANA,
        author_name: "Dana",
        thread_root_id: body.thread_root_id ?? null,
      });
      const id = `${made.id.slice(0, 19)}${body.client_id?.slice(19) ?? made.id.slice(19)}`;
      return this.change(made.id, { id });
    }
    // What the api saw is what there was when it was asked, however long the answer takes.
    const found = this.read(path, at, query);
    if (this.slow) await Bun.sleep(this.slow);
    if (found) return { messages: found };
    if (method === "PATCH") return this.change(at.message ?? "", init.body as object);
    if (path.endsWith("/reactions")) return this.find(at.message ?? "");
    if (path.endsWith("/chain")) return this.chain;
    if (path.endsWith("/unfurl")) return { cards: [] };
    if (path.endsWith("/channels")) return { channels: [] };
    return {};
  };

  private read(
    path: string,
    at: Record<string, string>,
    query: Record<string, unknown>,
  ): MessageRow[] | null {
    const thread = path.endsWith("/thread");
    if (!thread && !path.endsWith("/channels/{channel}/messages")) return null;
    if (typeof query.ids === "string") {
      const ids = query.ids.split(",");
      return this.rows.filter((row) => ids.includes(row.id));
    }
    const {
      before,
      after,
      limit = 50,
    } = query as {
      before?: string;
      after?: string;
      limit?: number;
    };
    const all = this.rows
      .filter((row) => row.thread_root_id === (thread ? at.message : null))
      .filter((row) => (!before || row.id < before) && (!after || row.id > after));
    const page = after ? all.slice(0, limit) : all.slice(-limit);
    return thread && !before && !after ? [this.find(at.message ?? ""), ...page] : page;
  }
}

let perch: FakePerch;

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  static last: QuietSocket | null = null;
  readyState = 0;
  constructor() {
    super();
    QuietSocket.last = this;
  }
  send(): void {}
  close(): void {}
}
let seq = 0;
function hear(type: string, payload: Record<string, unknown>): void {
  seq += 1;
  const envelope = { type, topic: `ws:${W}`, seq, ts: "", payload: { workspaceId: W, ...payload } };
  QuietSocket.last?.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(envelope) }));
}
const updated = (id: string, channelId = C) =>
  hear("message.updated", { channelId, messageId: id });
const created = (row: MessageRow) =>
  hear("message.created", {
    channelId: C,
    messageId: row.id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
  });

const methods = ["GET", "POST", "PATCH", "DELETE"] as const;
const real = {
  error: console.error,
  socket: globalThis.WebSocket,
  storage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  api: methods.map((method) => [method, api[method]] as const),
};
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});
beforeEach(() => {
  perch = new FakePerch();
  store.clear();
  resetOutbox();
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  // The virtual list measures its rows as they are committed, which React remarks on in development.
  console.error = (...said: unknown[]) => {
    if (!String(said[0]).startsWith("flushSync was called")) real.error(...said);
  };
  for (const method of methods) {
    Reflect.set(api, method, async (path: string, init: object = {}) => {
      const { answer } = perch;
      perch.out += 1;
      try {
        return {
          data: await answer(method, path, init),
          response: new Response(null, { status: 200 }),
        };
      } finally {
        perch.out -= 1;
      }
    });
  }
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", real.socket);
  console.error = real.error;
  for (const [method, original] of real.api) Reflect.set(api, method, original);
});
afterAll(() => {
  if (real.storage) Object.defineProperty(globalThis, "localStorage", real.storage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

// Everything here waits for what it expects, so a machine that is busy with something else only makes
// it slower.
setDefaultTimeout(60_000);
const wait = (ms = 60) => act(async () => void (await Bun.sleep(ms)));
/** Lets the page go on until something is so. When it never is, the expectation after it says what. */
async function until(so: () => boolean, forMs = 5_000): Promise<void> {
  const end = Date.now() + forMs;
  while (!so() && Date.now() < end) await wait(10);
}
/** Until the page has asked for nothing new for a moment. */
async function settled(): Promise<void> {
  for (let asked = -1; asked !== perch.asked.length || perch.out > 0; ) {
    asked = perch.asked.length;
    await wait(80);
  }
}

/** Renders a tree with the queries that are not what these tests are about already answered. */
async function open(tree: ReactNode): Promise<Mounted> {
  const client = newQueryClient();
  client.setDefaultOptions({ queries: { retry: false, staleTime: 60_000 } });
  client.setQueryData(meQuery.queryKey, { id: DANA, name: "Dana" } as never);
  client.setQueryData(membersQuery(W).queryKey, []);
  client.setQueryData(channelMembersQuery(W, C).queryKey, []);
  client.setQueryData(channelsQuery(W).queryKey, []);
  client.setQueryData(modelProfilesQuery(W).queryKey, []);
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const page = await mount(wrap(tree));
  await settled();
  return { ...page, render: (node) => page.render(wrap(node)) };
}

const room = (over: Partial<Parameters<typeof ChannelTranscript>[0]> = {}) => (
  <ChannelTranscript
    workspaceId={W}
    workspaceSlug="nest"
    channelId={C}
    channelName="general"
    canModerate={false}
    member
    {...over}
  />
);

async function leave(page: Mounted): Promise<void> {
  resetSocket();
  await page.unmount();
}

const button = (page: Mounted, label: string, nth = 0) =>
  page
    .all("button")
    .filter((one) => one.textContent === label || one.getAttribute("aria-label") === label)[nth];
const box = (page: Mounted, label: string) =>
  page.all("textarea").find((one) => one.getAttribute("aria-label") === label);
const composer = (page: Mounted) => box(page, "Say something in #general");
const messages = (page: Mounted) =>
  page.all("article").filter((one) => one.getAttribute("data-testid") === "message");
const unsent = (page: Mounted) =>
  page.all("article").find((one) => one.getAttribute("data-testid") === "unsent");
const flow = (page: Mounted, nth = 0) =>
  page.all("div").filter((one) => one.getAttribute("role") === "log")[nth];
const announced = (page: Mounted) =>
  page
    .all("div")
    .find((one) => one.getAttribute("data-testid") === "chat-announcements")
    ?.childNodes.map((line) => line.textContent) ?? [];
const scroll = (el: MiniElement | undefined, top: number) =>
  act(async () => {
    el?.scrollTo({ top });
    await Bun.sleep(20);
  });
async function send(field: MiniElement | undefined, text: string): Promise<void> {
  await typeInto(field, text);
  await fire(field, "onKeyDown", { key: "Enter", shiftKey: false });
}

describe("reading a conversation", () => {
  test("it goes back to the first thing that was said", async () => {
    for (let i = 0; i < 250; i += 1) perch.add();
    const page = await open(room());
    const has = (n: number) =>
      messages(page).some((one) => one.getAttribute("data-message-id") === idOf(n));
    expect(has(250)).toBe(true);
    expect(has(1)).toBe(false);
    for (let i = 0; i < 200 && !has(1); i += 1) await scroll(flow(page), 0);
    expect(has(1)).toBe(true);
    // And no further: there is nothing before it, so nothing more is asked for.
    const asked = perch.times("GET", "/messages").length;
    await scroll(flow(page), 1);
    await scroll(flow(page), 0);
    await settled();
    expect(perch.times("GET", "/messages")).toHaveLength(asked);
    await leave(page);
  });

  test("a long thread goes back to what it answers", async () => {
    const root = perch.add({ text: "the question" });
    for (let i = 0; i < 250; i += 1) perch.add({ thread_root_id: root.id, text: `reply ${i}` });
    const page = await open(room());
    await fire(button(page, "250 replies"), "onClick");
    await until(() => page.text().includes("reply 249"));
    expect(page.text()).toContain("reply 249");
    const thread = () => flow(page, 1)?.textContent ?? "";
    for (let i = 0; i < 200 && !thread().includes("the question"); i += 1) {
      await scroll(flow(page, 1), 0);
    }
    expect(thread()).toContain("the question");
    expect(flow(page, 1)?.textContent).toContain("reply 0");
    await leave(page);
  });

  test("a channel that could not be read says so, and is read when it is asked for again", async () => {
    perch.add({ text: "here all along" });
    const answer = perch.answer;
    perch.answer = async () => {
      throw new TypeError("Failed to fetch");
    };
    const page = await open(room());
    expect(page.text()).toContain("These messages could not be read.");
    expect(page.text()).not.toContain("Nothing has been said here yet.");
    perch.answer = answer;
    await fire(button(page, "Try again"), "onClick");
    await until(() => page.text().includes("here all along"));
    expect(page.text()).toContain("here all along");
    await leave(page);
  });

  test("a burst of events is read once, and another channel's not at all", async () => {
    for (let i = 0; i < 30; i += 1) perch.add();
    const page = await open(room());
    perch.asked = [];
    await act(async () => {
      for (let i = 0; i < 500; i += 1) updated(idOf((i % 30) + 1));
    });
    await settled();
    expect(perch.times("GET", "/messages").length).toBeLessThanOrEqual(2);
    // The sidebar counts messages, not edits.
    expect(perch.times("GET", "/channels")).toHaveLength(0);

    perch.asked = [];
    await act(async () => updated(idOf(3), "66666666-6666-4666-8666-666666666666"));
    await settled();
    expect(perch.asked).toEqual([]);
    await leave(page);
  });

  test("a bot that writes faster than the network answers is seen writing", async () => {
    const answer = perch.add({ author_type: "bot", author_id: GROK, text: "so far 0;" });
    const page = await open(room());
    perch.slow = 80;
    const seen = new Set<string>();
    let written = 0;
    for (; written < 80 && seen.size < 4; written += 1) {
      await act(async () => {
        perch.change(answer.id, { blocks: [{ type: "text", text: `so far ${written};` }] });
        updated(answer.id);
        await Bun.sleep(30);
      });
      seen.add(/so far \d+;/.exec(page.text())?.[0] ?? "");
    }
    expect(seen.size).toBe(4);
    await settled();
    expect(page.text()).toContain(`so far ${written - 1};`);
    await leave(page);
  });

  test("it has been read when it was on screen, in a page somebody can see", async () => {
    for (let i = 0; i < 60; i += 1) perch.add();
    const page = await open(room());
    expect(perch.reads).toEqual([idOf(60)]);
    const arrive = async () => {
      const row = perch.add();
      await act(async () => created(row));
      await settled();
    };
    await show("hidden");
    await arrive();
    expect(page.text()).toContain("message 61");
    expect(perch.reads).toHaveLength(1);
    await show("visible");
    await settled();
    expect(perch.reads).toEqual([idOf(60), idOf(61)]);

    // Further up, the newest message is not on screen either.
    await scroll(flow(page), 700);
    await arrive();
    expect(perch.reads).toHaveLength(2);
    await scroll(flow(page), 1e9);
    await until(() => perch.reads.length === 3);
    expect(perch.reads.at(-1)).toBe(idOf(62));
    await leave(page);
  });

  test("a day begins with its date, and every message says exactly when", async () => {
    perch.add({ created_at: "2026-08-01T14:32:00.000Z" });
    perch.add({ created_at: "2026-08-01T14:33:00.000Z" });
    perch.add({ created_at: "2026-08-22T14:40:00.000Z" });
    const page = await open(room());
    const days = page.all("p").filter((one) => one.getAttribute("data-testid") === "day");
    expect(days.map((one) => one.textContent)).toEqual([
      expect.stringContaining("August 1"),
      expect.stringContaining("August 22"),
    ]);
    const times = page.all("time");
    expect(times.map((one) => one.getAttribute("dateTime"))).toEqual(
      perch.rows.map((row) => row.created_at),
    );
    // Not today, so the time alone would be a guess.
    for (const one of times) expect(one.textContent).toContain("Aug");
    await leave(page);
  });

  test("a link opens at its message, and one that has gone says so", async () => {
    for (let i = 0; i < 400; i += 1) perch.add();
    let left = 0;
    const page = await open(
      room({ linked: { message: idOf(120) }, onLinkLeft: () => (left += 1) }),
    );
    await until(() => focused()?.getAttribute("data-message-id") === idOf(120));
    const at = messages(page).find((one) => one.hasAttribute("data-target"));
    expect(at?.getAttribute("data-message-id")).toBe(idOf(120));
    expect(focused()).toBe(at ?? null);
    // Around it is not the end, so nothing has been read up to there.
    expect(perch.reads).toEqual([]);
    await fire(button(page, "Jump to the latest"), "onClick");
    await until(() => page.text().includes("message 400"));
    expect(page.text()).toContain("message 400");
    expect(left).toBe(1);
    await leave(page);

    const gone = await open(room({ linked: { message: idOf(9999) } }));
    await until(() => gone.text().includes("message 400"));
    expect(gone.text()).toContain("That message is not here any more.");
    expect(gone.text()).toContain("message 400");
    await leave(gone);
  });

  test("read on from an old message to the end, it stays at the end of all that is said", async () => {
    for (let i = 0; i < 200; i += 1) perch.add();
    const page = await open(room({ linked: { message: idOf(120) } }));
    await until(() => focused()?.getAttribute("data-message-id") === idOf(120));
    const toEnd = async (last: string) => {
      for (let i = 0; i < 40 && !page.text().includes(last); i += 1) {
        await scroll(flow(page), 1e9);
        await settled();
      }
    };
    await toEnd("message 200");
    expect(button(page, "Jump to the latest")).toBeUndefined();
    // More at once than is read by name: what is on screen is read again, from the link to the end.
    const said = Array.from({ length: 450 }, () => perch.add());
    await act(async () => said.forEach(created));
    await settled();
    await toEnd("message 650");
    expect(page.text()).toContain("message 650");
    const has = (n: number) =>
      messages(page).some((one) => one.getAttribute("data-message-id") === idOf(n));
    // And without a gap where the end had been.
    for (let i = 0; i < 100 && !has(201); i += 1) {
      await scroll(flow(page), (flow(page)?.scrollTop ?? 0) - 600);
    }
    expect(has(200) && has(201) && has(202)).toBe(true);
    await leave(page);
  });

  test("a link further up in what is there already does not say that the end was seen", async () => {
    for (let i = 0; i < 90; i += 1) perch.add();
    const { answer } = perch;
    // The end of the channel is here before it is known where the message is.
    perch.answer = async (method, path, init) => {
      if (init.params?.query?.ids) await Bun.sleep(150);
      return answer(method, path, init);
    };
    const page = await open(room({ linked: { message: idOf(30) } }));
    await until(() => focused()?.getAttribute("data-message-id") === idOf(30));
    await settled();
    expect(perch.reads).toEqual([]);
    await scroll(flow(page), 1e9);
    await until(() => perch.reads.length > 0);
    expect(perch.reads).toEqual([idOf(90)]);
    await leave(page);
  });

  test("what changes while a thread is being opened is not missed", async () => {
    const root = perch.add({ text: "which way?" });
    const card = perch.add({ thread_root_id: root.id, text: "still running" });
    const page = await open(room());
    // The answer is on its way with the card as it was, and only then does the card move.
    perch.slow = 150;
    await fire(button(page, "1 replies"), "onClick");
    await wait(50);
    perch.change(card.id, { blocks: [{ type: "text", text: "decided" }] });
    updated(card.id);
    await until(() => page.text().includes("still running"));
    await until(() => page.text().includes("decided"), 2_000);
    expect(flow(page, 1)?.textContent).toContain("decided");
    await leave(page);
  });

  test("a link to a reply opens its thread", async () => {
    const root = perch.add({ text: "the question" });
    const reply = perch.add({ thread_root_id: root.id, text: "<@dana> what do you think?" });
    const page = await open(room({ linked: { message: reply.id } }));
    await until(() => focused() !== null);
    const thread = page.all("section").find((one) => one.getAttribute("data-testid") === "thread");
    expect(thread?.textContent).toContain("what do you think?");
    expect(focused()?.getAttribute("data-message-id")).toBe(reply.id);
    await leave(page);
  });

  test("a thread's header counts the bots that were let in, not the ones that were refused", async () => {
    const root = perch.add();
    const reply = perch.add({ thread_root_id: root.id });
    const hop = { from_name: null, mode: "consult" };
    perch.chain.hops = [
      { ...hop, hop: 1, to_name: "Alpha", status: "done" },
      { ...hop, hop: 2, to_name: "Beta", status: "refused" },
    ];
    const page = await open(room({ linked: { message: reply.id } }));
    await until(() => page.text().includes("1 hops"));
    expect(page.text()).toContain("Alpha");
    expect(page.text()).not.toContain("Beta");
    await leave(page);
  });

  test("what arrives is announced once, and a bot's answer when it has been written", async () => {
    perch.add();
    const page = await open(room());
    expect(announced(page)).toEqual([]);
    const row = perch.add({ text: "over to <@dana>" });
    await act(async () => created(row));
    await until(() => announced(page).length > 0);
    expect(announced(page)).toEqual(["Robin: over to @dana"]);
    // Scrolling moves rows in and out of the flow, which says nothing for itself.
    expect(flow(page)?.getAttribute("aria-live")).toBe("off");
    await scroll(flow(page), 0);
    expect(announced(page)).toHaveLength(1);
    await leave(page);

    const heard: string[] = [];
    const announcer = new Announcer((line) => heard.push(line), 300);
    const first = perch.find(idOf(1));
    const bot = (text: string) =>
      ({
        ...first,
        id: idOf(500),
        author_type: "bot",
        author_name: "Grok",
        blocks: [{ type: "text", text }],
      }) as MessageRow;
    announcer.follow([first], DANA);
    for (const text of ["…", "Half", "Half of", "Half of it."]) {
      announcer.follow([first, bot(text)], DANA);
      await Bun.sleep(5);
    }
    expect(heard).toEqual([]);
    await until(() => heard.length > 0);
    expect(heard).toEqual(["Grok: Half of it."]);
    // Somebody catching up is told how much there is.
    const many = Array.from({ length: 9 }, (_, i) => ({ ...first, id: idOf(600 + i) }));
    announcer.follow([first, ...many], DANA);
    expect(heard.at(-1)).toBe("9 new messages");
    announcer.stop();
  });
});

describe("saying something", () => {
  test("without a connection it stays in the flow, and goes when Perch answers", async () => {
    perch.add();
    let offline = true;
    perch.post = async () => {
      if (offline) throw new TypeError("Failed to fetch");
    };
    const page = await open(room());
    await send(composer(page), "written on a train");
    await until(() => page.text().includes("Not sent yet"));
    expect(unsent(page)?.textContent).toContain("written on a train");
    expect(unsent(page)?.textContent).toContain("Not sent yet");
    expect(composer(page)?.value).toBe("");
    expect(announced(page).at(-1)).toContain("Not sent yet");
    // Another channel, or another page: it is still being said.
    await leave(page);
    expect([...store.values()].join()).toContain("written on a train");
    const back = await open(room());
    expect(back.text()).toContain("written on a train");

    offline = false;
    await fire(button(back, "Try again"), "onClick");
    await until(() => messages(back).length === 2 && !unsent(back));
    expect(messages(back).at(-1)?.textContent).toContain("written on a train");
    expect(unsent(back)).toBeUndefined();
    expect(store.size).toBe(0);
    await leave(back);
  });

  test("the reader is taken to the end for what they say, and for nothing else", async () => {
    for (let i = 0; i < 150; i += 1) perch.add();
    // Refused some time ago, and still here for its author to decide about.
    getOutbox().open(DANA);
    perch.post = async () => {
      throw new RequestFailed(422, { error: { code: "validation", message: "not that" } });
    };
    getOutbox().say({
      userId: DANA,
      workspaceId: W,
      channelId: C,
      threadRootId: null,
      chat: null,
      text: "refused",
      file: null,
    });
    await until(() => getOutbox().snapshot()[0]?.state === "refused");
    resetOutbox();

    const page = await open(room({ linked: { message: idOf(60) } }));
    await until(() => focused()?.getAttribute("data-message-id") === idOf(60));
    const at = flow(page)?.scrollTop ?? 0;
    expect(at).toBeGreaterThan(0);
    // The outbox is a chunk of its own, and may come after the messages.
    await act(async () => getOutbox().open(DANA));
    await settled();
    expect(flow(page)?.scrollTop).toBe(at);

    let arrive = () => {};
    perch.post = () =>
      new Promise((resolve) => {
        arrive = resolve;
      });
    await send(composer(page), "fine");
    await until(() => (flow(page)?.scrollTop ?? 0) > at);
    expect(flow(page)?.scrollTop).toBeGreaterThan(at);
    // The way there takes a few frames; gone up to read again once it is over, before it arrived.
    await wait(200);
    await scroll(flow(page), 1_200);
    await wait();
    expect(flow(page)?.scrollTop).toBe(1_200);
    await act(async () => arrive());
    await until(() => perch.rows.length === 151 && getOutbox().snapshot().length === 2);
    await settled();
    await settled();
    expect(flow(page)?.scrollTop).toBe(1_200);
    await leave(page);
  });

  test("a reply that was refused after its thread was closed is not out of sight", async () => {
    const root = perch.add({ text: "the question" });
    const page = await open(room());
    let refuse = () => {};
    perch.post = () =>
      new Promise((_, reject) => {
        refuse = () =>
          reject(new RequestFailed(422, { error: { code: "x", message: "not that" } }));
      });
    await fire(button(page, "Reply"), "onClick");
    await send(box(page, "Reply in this thread"), "the answer");
    await fire(button(page, "Close thread"), "onClick");
    expect(button(page, "A reply here has not been sent.")).toBeUndefined();
    await act(async () => refuse());
    await until(() => button(page, "A reply here has not been sent.") !== undefined);
    await fire(button(page, "A reply here has not been sent."), "onClick");
    await wait();
    expect(unsent(page)?.textContent).toContain("the answer");
    expect(getOutbox().snapshot()[0]?.threadRootId).toBe(root.id);
    await leave(page);
  });

  test("a channel that could not be read says so above what waits to be sent in it", async () => {
    perch.answer = async () => {
      throw new TypeError("Failed to fetch");
    };
    const page = await open(room());
    await send(composer(page), "written anyway");
    await until(() => page.text().includes("Not sent yet"));
    expect(page.text()).toContain("These messages could not be read.");
    expect(button(page, "Try again")).toBeDefined();
    await leave(page);
  });

  test("the answer that was lost and the event that was not are one message", async () => {
    const page = await open(room());
    let answer = () => {};
    perch.post = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await send(composer(page), "only once");
    // Stored, and told to everybody, while its author's own request is still out.
    const [said] = getOutbox().snapshot();
    const row = perch.add({ text: "only once", author_id: DANA, author_name: "Dana" });
    const stored = perch.change(row.id, {
      id: `${row.id.slice(0, 19)}${said?.clientId.slice(19)}`,
    });
    await act(async () => created(stored));
    await until(() => messages(page).length === 1);
    expect(page.text().split("only once")).toHaveLength(2);
    answer();
    await leave(page);
  });

  test("in a new chat with a bot, what is typed meanwhile stays, and a second message joins the first", async () => {
    const answers: (() => void)[] = [];
    perch.post = () => new Promise((resolve) => answers.push(resolve));
    const page = await open(
      <BotChat
        workspaceId={W}
        workspaceSlug="nest"
        channelId={C}
        bot={{ id: GROK, name: "Grok", handle: "grok" } as BotRow}
        canPickBrain={false}
        brain={null}
        archived={false}
      />,
    );
    const field = () => box(page, "Say something to Grok");
    await send(field(), "hello");
    await send(field(), "and another thing");
    await typeInto(field(), "half a sent");
    expect(answers).toHaveLength(1);
    await act(async () => answers[0]?.());
    await until(() => answers.length === 2);
    expect(field()?.value).toBe("half a sent");
    await act(async () => answers[1]?.());
    await until(() => messages(page).length === 2);
    expect(field()?.value).toBe("half a sent");
    const [root, reply] = perch.rows;
    expect(perch.rows).toHaveLength(2);
    expect(root?.thread_root_id).toBeNull();
    expect(reply?.thread_root_id).toBe(root?.id ?? "");
    expect(messages(page).map((one) => one.textContent)).toEqual([
      expect.stringContaining("hello"),
      expect.stringContaining("and another thing"),
    ]);
    await leave(page);
  });

  test("a bot answers on the brain that was picked just before it was spoken to", async () => {
    const page = await open(
      <BotChat
        workspaceId={W}
        workspaceSlug="nest"
        channelId={C}
        bot={{ id: GROK, name: "Grok", handle: "grok" } as BotRow}
        canPickBrain
        brain={null}
        archived={false}
      />,
    );
    const { answer } = perch;
    let picked = () => {};
    const asked: string[] = [];
    perch.answer = async (method, path, init) => {
      if (method !== "GET") asked.push(path.endsWith("/install/{channel}") ? "pick" : "say");
      if (!path.endsWith("/install/{channel}")) return answer(method, path, init);
      return new Promise((resolve) => {
        picked = () => resolve({});
      });
    };
    const brain = page.all("select").find((one) => one.getAttribute("id")?.endsWith("-brain"));
    await fire(brain, "onChange", { target: { value: "" } });
    await send(box(page, "Say something to Grok"), "who are you on?");
    await wait();
    expect(asked).toEqual(["pick"]);
    await act(async () => picked());
    await until(() => messages(page).length === 1);
    expect(asked.slice(0, 2)).toEqual(["pick", "say"]);
    await leave(page);
  });
});

describe("a message's actions", () => {
  test("a delete asks first, and there is a button to the actions where nothing hovers", async () => {
    perch.add({ author_id: DANA });
    const page = await open(room());
    await fire(button(page, "Delete"), "onClick");
    await settled();
    expect(perch.asked.filter((one) => one.method === "DELETE")).toEqual([]);
    // Closed, the toolbar takes no press that it does not show.
    const toolbar = () =>
      page
        .all("div")
        .find((one) => one.getAttribute("aria-label") === "Actions on Robin's message");
    expect(toolbar()?.getAttribute("class")).toContain("pointer-events-none");
    await fire(button(page, "More actions"), "onClick");
    expect(button(page, "More actions")?.getAttribute("aria-expanded")).toBe("true");
    expect(toolbar()?.getAttribute("class")).not.toContain("pointer-events-none");
    await leave(page);
  });

  test("saving another message for later leaves an edit alone", async () => {
    perch.add();
    perch.add({ author_id: DANA, text: "mine" });
    const page = await open(room());
    await fire(button(page, "Edit"), "onClick");
    const editor = () => page.all("textarea").find((one) => one.getAttribute("name") === "text");
    if (editor()) (editor() as MiniElement).value = "rewritten at length";
    await fire(button(page, "Save for later"), "onClick");
    await settled();
    expect(perch.times("PATCH", "/messages/{message}")).toHaveLength(1);
    expect(editor()?.value).toBe("rewritten at length");
    await leave(page);
  });

  test("the keyboard goes into what opens, and back to what opened it", async () => {
    perch.add({ author_id: DANA });
    const page = await open(room());
    const press = async (label: string) => {
      button(page, label)?.focus();
      await fire(button(page, label), "onClick");
      await wait();
    };
    await press("Edit");
    expect(focused()?.getAttribute("name")).toBe("text");
    await fire(focused() ?? undefined, "onKeyDown", { key: "Escape" });
    expect(focused()?.textContent).toBe("Edit");

    await press("Reply");
    expect(focused()?.getAttribute("aria-label")).toBe("Reply in this thread");
    await fire(button(page, "Close thread"), "onClick");
    // The Close button was not what had the focus here, the box above it was: it goes with it.
    expect(focused()?.textContent).toBe("Reply");

    await press("React");
    expect(focused()?.getAttribute("aria-label")).toBe("React with \u{1F44D}");
    const picker = () =>
      page.all("div").find((one) => one.getAttribute("aria-label") === "React with");
    await fire(picker(), "onKeyDown", { key: "Escape" });
    expect(picker()).toBeUndefined();
    expect(focused()?.textContent).toBe("React");
    await press("React");
    await fire(button(page, "React with \u{1F44D}"), "onClick");
    expect(focused()?.textContent).toBe("React");
    await leave(page);
  });

  test("what a message said before is opened with the keyboard in it, and closed the same way", async () => {
    perch.add({ edited_at: "2026-09-15T09:05:00.000Z" });
    const page = await open(room());
    button(page, "(edited)")?.focus();
    await fire(button(page, "(edited)"), "onClick");
    await wait();
    expect(focused()?.getAttribute("aria-label")).toBe("Edit history");
    await fire(focused() ?? undefined, "onKeyDown", { key: "Escape" });
    expect(focused()?.textContent).toBe("(edited)");
    await leave(page);
  });

  test("after a link into one thread, the next one opened is one to write in", async () => {
    const first = perch.add({ text: "the question" });
    const reply = perch.add({ thread_root_id: first.id, text: "an answer" });
    perch.add({ text: "another question" });
    const page = await open(room({ linked: { message: reply.id } }));
    await until(() => focused()?.getAttribute("data-message-id") === reply.id);
    await fire(button(page, "Close thread"), "onClick");
    button(page, "Reply", 1)?.focus();
    await fire(button(page, "Reply", 1), "onClick");
    await wait();
    expect(focused()?.getAttribute("aria-label")).toBe("Reply in this thread");
    await leave(page);
  });

  test("what is done with a message that was not sent leaves the keyboard on the page", async () => {
    perch.add();
    const refusal = new RequestFailed(422, { error: { code: "validation", message: "not that" } });
    let refused = true;
    perch.post = async () => {
      if (refused) throw refusal;
      await Bun.sleep(150);
    };
    const page = await open(room());
    const refuse = async () => {
      refused = true;
      await send(composer(page), "again and again");
      await until(() => unsent(page)?.textContent.includes("not that") ?? false);
      refused = false;
    };
    await refuse();
    button(page, "Edit")?.focus();
    await fire(button(page, "Edit"), "onClick");
    await wait();
    expect(unsent(page)).toBeUndefined();
    expect(composer(page)?.value).toBe("again and again");
    expect(focused()?.getAttribute("aria-label")).toBe("Say something in #general");

    await refuse();
    button(page, "Try again")?.focus();
    await fire(button(page, "Try again"), "onClick");
    await wait();
    expect(focused()?.getAttribute("role")).toBe("log");
    await until(() => messages(page).length === 2);
    await leave(page);
  });

  test("an archived channel is read, and offers nothing it would refuse", async () => {
    perch.add({
      author_type: "bot",
      author_id: GROK,
      blocks: [{ type: "approve_deny", id: "deploy", text: "Deploy?" }],
    });
    perch.add({ author_id: DANA });
    const page = await open(room({ archived: true }));
    expect(composer(page)).toBeUndefined();
    expect(page.text()).toContain("This channel has been put away.");
    for (const label of ["React", "Pin", "Edit", "Delete", "Reply"]) {
      expect(button(page, label)).toBeUndefined();
    }
    expect(button(page, "Save for later")).toBeDefined();
    const approve = button(page, "Approve");
    expect(approve?.hasAttribute("disabled")).toBe(true);
    await leave(page);
  });

  test("the newest identifiers are the ones that become cards", async () => {
    for (let i = 1; i <= 25; i += 1) perch.add({ text: `see session:s${i}` });
    const page = await open(room());
    const asked = perch.times("POST", "/unfurl").at(-1)?.body as { identifiers: string[] };
    const { identifiers } = asked;
    expect(identifiers).toHaveLength(20);
    expect(identifiers).toContain("session:s25");
    expect(identifiers).not.toContain("session:s5");
    await leave(page);
  });
});
