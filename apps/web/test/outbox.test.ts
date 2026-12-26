import { expect, test } from "bun:test";
import { newClientId, Outbox, type SayInput, type Unsent } from "../src/chat/outbox.ts";
import { RequestFailed } from "../src/lib/api.ts";
import type { MessageRow } from "../src/lib/queries.ts";

/** What has been said and has not arrived: never lost, never twice, and in the order it was said. */

class MemoryStorage {
  private readonly items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  key = (index: number) => [...this.items.keys()][index] ?? null;
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => void this.items.set(key, value);
  removeItem = (key: string) => void this.items.delete(key);
}

/** An api that answers when, and how, the test says. */
class FakeApi {
  /** What was asked for, in order: every attempt. */
  asked: Unsent[] = [];
  /** What it stored: one row per client id, as the real one has it. */
  stored: { text: string; root: string | null }[] = [];
  private byClient = new Map<string, MessageRow>();
  outcomes: ("ok" | "offline" | "lost" | Error)[] = [];

  post = async (message: Unsent): Promise<MessageRow> => {
    this.asked.push(message);
    const outcome = this.outcomes.shift() ?? "ok";
    await Bun.sleep(1);
    if (outcome === "offline") throw new TypeError("Failed to fetch");
    if (outcome instanceof Error) throw outcome;
    const known = this.byClient.get(message.clientId);
    const row =
      known ??
      ({
        id: `01900000-0000-7000-${message.clientId.slice(19)}`,
        thread_root_id: message.threadRootId,
        author_type: "user",
        author_id: message.userId,
      } as MessageRow);
    if (!known) {
      this.byClient.set(message.clientId, row);
      this.stored.push({ text: message.text, root: message.threadRootId });
    }
    if (outcome === "lost") throw new TypeError("Failed to fetch");
    return row;
  };
}

const said = (text: string, over: Partial<SayInput> = {}): SayInput => ({
  userId: "dana",
  workspaceId: "w",
  channelId: "c",
  threadRootId: null,
  chat: null,
  text,
  file: null,
  ...over,
});

const refusedWith = (status: number, message: string) =>
  new RequestFailed(status, { error: { code: "conflict", message } });

const standing = (outbox: Outbox) => outbox.snapshot().map((one) => `${one.text}: ${one.state}`);

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) await Bun.sleep(2);
  expect(condition()).toBe(true);
}

test("said without a connection: kept, shown, and sent in order when it is back", async () => {
  const api = new FakeApi();
  const storage = new MemoryStorage();
  const outbox = new Outbox({ post: api.post, storage, retryMs: 60_000 });
  outbox.open("dana");
  api.outcomes = ["offline", "offline", "offline"];
  for (const text of ["first", "second", "third"]) {
    outbox.say(said(text));
    await Bun.sleep(5);
  }
  expect(api.stored).toEqual([]);
  expect(standing(outbox)).toEqual(["first: held", "second: held", "third: held"]);
  // Only ever the first is tried: the others would arrive before it.
  expect(api.asked.map((one) => one.text)).toEqual(["first", "first", "first"]);
  expect(storage.length).toBe(3);

  // Tried again by itself it goes on saying that it has not been sent; asked to, it shows the try.
  const stuck = () => outbox.snapshot().map((one) => one.stuck);
  api.outcomes = ["offline"];
  outbox.tryHeld();
  expect(stuck()).toEqual([true, true, true]);
  await Bun.sleep(5);
  api.outcomes = ["offline"];
  outbox.tryAgain(outbox.snapshot()[0]?.clientId ?? "");
  expect(stuck()).toEqual([false, false, false]);
  await Bun.sleep(5);
  expect(stuck()).toEqual([true, true, true]);

  outbox.connected();
  await until(() => api.stored.length === 3);
  expect(api.stored.map((one) => one.text)).toEqual(["first", "second", "third"]);
  await until(() => storage.length === 0);
});

test("a page that is closed and opened again sends what it had not, once", async () => {
  const api = new FakeApi();
  const storage = new MemoryStorage();
  api.outcomes = ["lost"];
  const first = new Outbox({ post: api.post, storage, retryMs: 60_000 });
  first.open("dana");
  first.say(said("the answer is lost"));
  await Bun.sleep(5);
  first.say(said("never got its turn"));
  expect(storage.length).toBe(2);

  const second = new Outbox({ post: api.post, storage });
  second.open("somebody else");
  await Bun.sleep(5);
  expect(second.snapshot()).toEqual([]);
  second.open("dana");
  await until(() => storage.length === 0);
  // Asked for twice under one id, and stored once.
  expect(api.stored.map((one) => one.text)).toEqual(["the answer is lost", "never got its turn"]);
});

test("after an hour nothing is sent unasked: it is shown, and its author decides", async () => {
  const api = new FakeApi();
  const storage = new MemoryStorage();
  let now = Date.now();
  api.outcomes = ["offline"];
  const first = new Outbox({ post: api.post, storage, now: () => now, retryMs: 60_000 });
  first.open("dana");
  const id = first.say(said("lunch?"));
  await Bun.sleep(5);

  now += 2 * 3600 * 1000;
  const second = new Outbox({ post: api.post, storage, now: () => now });
  second.open("dana");
  await Bun.sleep(5);
  expect(standing(second)).toEqual(["lunch?: refused"]);
  expect(api.stored).toEqual([]);
  second.tryAgain(id);
  await until(() => api.stored.length === 1);
});

test("a refusal keeps the text and says why, and holds nobody else up", async () => {
  const api = new FakeApi();
  const outbox = new Outbox({ post: api.post, storage: null });
  outbox.open("dana");
  api.outcomes = [refusedWith(422, "that file is not in this workspace")];
  const id = outbox.say(said("refused"));
  outbox.say(said("fine"));
  await until(() => api.stored.length === 1);
  expect(outbox.snapshot()[0]).toMatchObject({
    text: "refused",
    state: "refused",
    reason: "that file is not in this workspace",
  });
  outbox.tryAgain(id);
  await until(() => api.stored.length === 2);

  // An api that is failing is not a connection that is gone: it is asked a few times, and then the
  // message is its author's again.
  api.outcomes = Array.from({ length: 4 }, () => refusedWith(500, "internal error"));
  outbox.say(said("unlucky"));
  for (let i = 0; i < 4; i += 1) {
    await Bun.sleep(5);
    if (outbox.snapshot().at(-1)?.state === "held") outbox.tryHeld();
  }
  expect(outbox.snapshot().at(-1)).toMatchObject({ state: "refused", reason: "internal error" });
});

test("everything said before a new chat has begun belongs to that one chat", async () => {
  const api = new FakeApi();
  const outbox = new Outbox({ post: api.post, storage: null, retryMs: 60_000 });
  outbox.open("dana");
  api.outcomes = ["offline"];
  const chat = newClientId();
  outbox.say(said("hello", { chat }));
  outbox.say(said("and another thing", { chat }));
  await Bun.sleep(5);
  expect(outbox.rootOf(chat)).toBeNull();
  outbox.connected();
  await until(() => api.stored.length === 2);
  const root = outbox.rootOf(chat);
  expect(root).not.toBeNull();
  expect(api.stored).toEqual([
    { text: "hello", root: null },
    { text: "and another thing", root },
  ]);
});

test("a chat whose first message is thrown away begins with the next one", async () => {
  const api = new FakeApi();
  const outbox = new Outbox({ post: api.post, storage: null });
  outbox.open("dana");
  api.outcomes = [refusedWith(422, "no")];
  const chat = newClientId();
  const first = outbox.say(said("refused", { chat }));
  outbox.say(said("second", { chat }));
  await Bun.sleep(10);
  // It cannot go before the message it would answer.
  expect(api.asked).toHaveLength(1);
  outbox.discard(first);
  await until(() => api.stored.length === 1);
  expect(api.stored).toEqual([{ text: "second", root: null }]);
});

test("another tab that sent it takes it off this one's list", () => {
  const outbox = new Outbox({ post: () => new Promise(() => {}), storage: null });
  outbox.open("dana");
  const id = outbox.say(said("sent over there"));
  outbox.forgotten(`perch.outbox.${id}`);
  expect(outbox.snapshot()).toEqual([]);
});

test("a client id is a UUIDv7, and a later one sorts after", () => {
  const ids = Array.from({ length: 50 }, () => newClientId());
  for (const id of ids) {
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  expect([...ids].sort()).toEqual(ids);
  const made = Number.parseInt((ids[0] ?? "").replaceAll("-", "").slice(0, 12), 16);
  expect(Math.abs(made - Date.now())).toBeLessThan(5_000);
});
