import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WsClientOp, WsServerEnvelope } from "@perch/events";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { PerchSocket, refetchOnResync } from "../src/lib/ws.ts";

/**
 * The /api/ws client against an api that behaves the way `apps/api/src/ws/server.ts` does with a
 * database across a network: a `subscribe` is authorized first and confirmed a moment later, and
 * an op that arrives in between is handled before there is a subscription.
 */

const TOPIC = "ws:01a29af6-c5fb-75aa-a164-08e924b81b8d";

type Published = { seq: number; type: string };

/** The api's side: one topic's events, and whatever sockets are open. */
class FakeApi {
  published: Published[] = [];
  /** What its count began at: an api that restarted begins past whatever it had given out. */
  base = 0;
  /** How far back a replay reaches; an older `after_seq` is a gap. */
  oldest = 1;
  ops: WsClientOp[] = [];
  refused: string[] = [];
  present: string | null = null;
  sockets: FakeWebSocket[] = [];

  get seq(): number {
    return this.published.at(-1)?.seq ?? this.base;
  }
  publish(type: string): void {
    const event = { seq: this.seq + 1, type };
    this.published.push(event);
    for (const socket of this.sockets) if (socket.subscribed) socket.deliver(type, event.seq);
  }
  restart(base = 0): void {
    this.published = [];
    this.base = base;
    this.oldest = base + 1;
  }
  /** One that nobody is sent, as when a socket could not take it. */
  lose(type: string): void {
    this.published.push({ seq: this.seq + 1, type });
  }
}

let api: FakeApi;

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  subscribed = false;

  constructor(readonly url: string) {
    super();
    api.sockets.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }, 1);
  }

  deliver(type: string, seq: number, payload: unknown = {}, topic = TOPIC): void {
    const envelope = { type, topic, seq, ts: new Date().toISOString(), payload };
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(envelope) }));
  }

  send(raw: string): void {
    const op = JSON.parse(raw) as WsClientOp;
    api.ops.push(op);
    if (op.op === "subscribe") {
      // The membership check: a round trip to the database.
      setTimeout(() => {
        this.subscribed = true;
        const quiet = api.published.length === 0;
        this.deliver("subscribed", api.seq, { topic: TOPIC, ...(quiet ? { quiet } : {}) });
      }, 5);
    } else if (op.op === "presence") {
      if (this.subscribed) api.present = op.status;
    } else if (op.op === "resume") {
      if (!this.subscribed) api.refused.push("subscribe to the topic before resuming");
      else if (op.after_seq < api.oldest - 1) {
        this.deliver("resync", api.seq, { oldest: api.oldest, latest: api.seq });
      } else {
        const missed = api.published.filter((event) => event.seq > op.after_seq);
        for (const event of missed) this.deliver(event.type, event.seq);
        this.deliver("subscribed", api.seq, {
          topic: TOPIC,
          resumed: true,
          replayed: missed.length,
        });
      }
    }
  }

  close(): void {
    this.readyState = 3;
    api.sockets = api.sockets.filter((one) => one !== this);
    this.dispatchEvent(new Event("close"));
  }
}

const realWebSocket = globalThis.WebSocket;
const realDocument = Reflect.get(globalThis, "document");
let socket: PerchSocket;
let heard: WsServerEnvelope[];

const types = () => heard.map((envelope) => envelope.type).filter((type) => type.includes("."));

beforeEach(async () => {
  api = new FakeApi();
  heard = [];
  Reflect.set(globalThis, "WebSocket", FakeWebSocket);
  Reflect.set(globalThis, "document", {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  });
  socket = new PerchSocket("ws://perch.test/api/ws");
  socket.onEvent((envelope) => heard.push(envelope));
  socket.subscribe(TOPIC);
  socket.start();
  await Bun.sleep(20);
});

afterEach(() => {
  socket.stop();
  Reflect.set(globalThis, "WebSocket", realWebSocket);
  Reflect.set(globalThis, "document", realDocument);
});

/** The connection drops, `meanwhile` happens without this tab, and it comes back. */
async function drop(meanwhile: () => void): Promise<void> {
  api.sockets[0]?.close();
  meanwhile();
  heard = [];
  await Bun.sleep(560);
}

describe("the /api/ws client", () => {
  test("a person is shown as here once the api has the subscription", () => {
    expect(api.present).toBe("online");
  });

  test("after a reconnect, what was missed is replayed", async () => {
    api.publish("message.created");
    await drop(() => {
      api.publish("message.updated");
      api.publish("reaction.added");
    });
    expect(api.refused).toEqual([]);
    expect(types()).toEqual(["message.updated", "reaction.added"]);
  });

  test("a topic nothing had been published on yet is resumed too", async () => {
    expect(api.seq).toBe(0);
    await drop(() => api.publish("message.created"));
    expect(types()).toEqual(["message.created"]);
  });

  test("a gap the replay cannot fill has every query read again", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["workspace", "w", "messages", "c"], []);
    const off = refetchOnResync(socket, queryClient);
    api.publish("message.created");
    await drop(() => {
      api.publish("message.created");
      api.publish("message.created");
      api.oldest = 3;
    });
    off();
    const state = queryClient.getQueryState(["workspace", "w", "messages", "c"]);
    expect(state?.isInvalidated).toBe(true);
  });

  test("what was read before the first subscription is read once more, and nothing else is", async () => {
    // The page read over REST while the socket was still connecting, and something was said then.
    const queryClient = new QueryClient();
    const workspaceId = TOPIC.slice(3);
    const reads: string[] = [];
    const watch = (key: string[], read: () => Promise<string>) => {
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: () => {
          reads.push(key.at(-1) ?? "");
          return read();
        },
      });
      return observer.subscribe(() => {});
    };
    socket.stop();
    socket = new PerchSocket("ws://perch.test/api/ws");
    const offs = [
      refetchOnResync(socket, queryClient),
      watch(["workspace", workspaceId, "messages"], async () => "read"),
      watch(["workspace", workspaceId, "slow"], () => Bun.sleep(30).then(() => "read")),
      watch(["hub"], async () => "read"),
    ];
    await Bun.sleep(0);
    api.publish("message.created");
    socket.subscribe(TOPIC);
    socket.start();
    await Bun.sleep(100);
    // One whose request was still out may have been answered from before the message as well.
    expect(reads).toEqual(["messages", "slow", "hub", "messages", "slow"]);

    // A reconnect replays what was missed: that is not another first time.
    await drop(() => api.publish("message.created"));
    expect(reads).toHaveLength(5);
    for (const off of offs) off();
  });

  test("what could not be read while Perch was away is read when it answers", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let away = true;
    const observer = new QueryObserver(queryClient, {
      queryKey: ["workspace", TOPIC.slice(3), "messages"],
      queryFn: async () => {
        if (away) throw new TypeError("Failed to fetch");
        return "read";
      },
    });
    socket.stop();
    socket = new PerchSocket("ws://perch.test/api/ws");
    const offs = [refetchOnResync(socket, queryClient), observer.subscribe(() => {})];
    await Bun.sleep(5);
    expect(observer.getCurrentResult().isError).toBe(true);
    away = false;
    api.publish("message.created");
    socket.subscribe(TOPIC);
    socket.start();
    await Bun.sleep(100);
    expect(observer.getCurrentResult().data).toBe("read");
    for (const off of offs) off();
  });

  test("a topic nothing was ever published on had nothing to miss", async () => {
    const queryClient = new QueryClient();
    socket.stop();
    socket = new PerchSocket("ws://perch.test/api/ws");
    const off = refetchOnResync(socket, queryClient);
    const key = ["workspace", TOPIC.slice(3), "messages"];
    queryClient.setQueryData(key, []);
    socket.subscribe(TOPIC);
    socket.start();
    await Bun.sleep(20);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    off();
  });

  test("what never arrived is asked for as soon as the next event shows it", async () => {
    api.publish("message.created");
    api.lose("message.updated");
    api.lose("message.deleted");
    api.ops = [];
    api.publish("reaction.added");
    api.publish("reaction.removed");
    expect(api.ops).toEqual([{ op: "resume", topic: TOPIC, after_seq: 1 }]);
    expect(new Set(types())).toEqual(
      new Set([
        "message.created",
        "message.updated",
        "message.deleted",
        "reaction.added",
        "reaction.removed",
      ]),
    );
    // And from there on it counts one by one again.
    api.ops = [];
    api.publish("message.created");
    expect(api.ops).toEqual([]);
  });

  test("an api that restarted and has said more since than this tab had heard is a gap too", async () => {
    for (let i = 0; i < 3; i++) api.publish("message.created");
    await drop(() => {
      api.restart(1_000);
      for (let i = 0; i < 6; i++) api.publish("channel.created");
    });
    expect(heard.some((envelope) => envelope.type === "resync")).toBe(true);
  });

  test("a topic whose count begins somewhere, with nothing on it, had nothing to miss", async () => {
    socket.stop();
    api.restart(5_000);
    socket = new PerchSocket("ws://perch.test/api/ws");
    const first: string[] = [];
    socket.onFirstHeard((topic) => first.push(topic));
    socket.subscribe(TOPIC);
    socket.start();
    await Bun.sleep(20);
    expect(first).toEqual([]);
    socket.stop();
    api.publish("message.created");
    socket = new PerchSocket("ws://perch.test/api/ws");
    socket.onFirstHeard((topic) => first.push(topic));
    socket.subscribe(TOPIC);
    socket.start();
    await Bun.sleep(20);
    expect(first).toEqual([TOPIC]);
  });

  test("an api that restarted counts from the start again, which is a gap as well", async () => {
    for (let i = 0; i < 5; i++) api.publish("message.created");
    await drop(() => {
      api.restart();
      api.publish("message.created");
    });
    expect(heard.some((envelope) => envelope.type === "resync")).toBe(true);
    // And the tab counts with it from here: the next gap is replayed, not taken for old news.
    await drop(() => api.publish("message.updated"));
    expect(types()).toEqual(["message.updated"]);
  });
});
