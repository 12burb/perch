import { describe, expect, test } from "bun:test";
import type { BusEvent } from "@perch/events";
import { createBus, InProcessBus, personalTopic, topicsFor } from "../src/index.ts";

const WS = "01926a1e-0000-7000-8000-000000000001";
const USER = "01926a1e-0000-7000-8000-000000000002";
const CHANNEL = "01926a1e-0000-7000-8000-000000000003";

describe("@perch/bus in-process", () => {
  test("publish validates the payload, stamps the envelope, and delivers to type and wildcard subscribers", async () => {
    const bus = createBus({ now: () => new Date("2026-09-13T00:00:00Z") });
    const seen: string[] = [];
    bus.subscribe("presence.changed", (e) => {
      seen.push(`typed:${e.payload.status}`);
    });
    bus.subscribe("*", (e) => {
      seen.push(`all:${e.type}`);
    });
    const { event, seqs } = await bus.publish(
      "presence.changed",
      { workspaceId: WS, userId: USER, status: "online" },
      { actor: { type: "user", id: USER } },
    );
    expect(seen.sort()).toEqual(["all:presence.changed", "typed:online"]);
    expect(event.ts).toBe("2026-09-13T00:00:00.000Z");
    expect(event.topics).toEqual([`ws:${WS}`]);
    expect(seqs).toEqual({ [`ws:${WS}`]: 1 });
    await expect(
      bus.publish("presence.changed", {
        workspaceId: WS,
        userId: USER,
        status: "asleep" as "online",
      }),
    ).rejects.toThrow();
  });

  test("a throwing subscriber never fails the publisher and is reported once", async () => {
    const errors: unknown[] = [];
    const bus = createBus({ onError: (err) => errors.push(err) });
    bus.subscribe("channel.created", () => {
      throw new Error("audit sink down");
    });
    const delivered: BusEvent[] = [];
    bus.subscribe("channel.created", (e) => {
      delivered.push(e);
    });
    await bus.publish("channel.created", { workspaceId: WS, channelId: CHANNEL, type: "public" });
    expect(errors).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  test("topics are bounded: the oldest one nobody listens to is forgotten first (ADR-0165)", async () => {
    const bus = new InProcessBus({ maxTopics: 2 });
    const SESSION = "01926a1e-0000-7000-8000-00000000000e";
    const say = (topic: string) =>
      bus.publish(
        "session.status",
        { workspaceId: WS, sessionId: SESSION, status: "running" },
        {
          actor: { type: "system" },
          topics: [topic],
        },
      );
    await say("session:a");
    await say("session:b");
    // b is the newer of the two; a third topic pushes a out.
    await say("session:c");
    expect(bus.replay("session:a", 0)).toEqual({ kind: "unknown_topic" });
    expect(bus.replay("session:b", 0).kind).toBe("events");
    expect(bus.replay("session:c", 0).kind).toBe("events");
    // A topic somebody is subscribed to is never the one forgotten.
    bus.subscribeTopic("session:b", () => {});
    await say("session:d");
    expect(bus.replay("session:b", 0).kind).toBe("events");
    expect(bus.replay("session:c", 0)).toEqual({ kind: "unknown_topic" });
  });

  test("per-topic seq numbers, topic subscribers, and replay after a seq", async () => {
    const bus = new InProcessBus({ replayBuffer: 3 });
    const topic = `channel:${CHANNEL}`;
    const got: number[] = [];
    bus.subscribeTopic(topic, (_event, seq) => {
      got.push(seq);
    });
    for (let i = 0; i < 5; i++) {
      await bus.publish(
        "message.created",
        {
          workspaceId: WS,
          channelId: CHANNEL,
          messageId: USER,
          authorType: "user",
          authorId: USER,
        },
        { topics: [topic, `ws:${WS}`] },
      );
    }
    expect(got).toEqual([1, 2, 3, 4, 5]);
    expect(bus.seq(topic)).toBe(5);
    expect(bus.seq(`ws:${WS}`)).toBe(5);

    const tail = bus.replay(topic, 3);
    expect(tail.kind).toBe("events");
    if (tail.kind === "events") expect(tail.events.map((e) => e.seq)).toEqual([4, 5]);
    expect(bus.replay(topic, 5)).toEqual({ kind: "events", events: [] });
    // Only the last 3 are buffered: after_seq 0 is a gap the client must refetch.
    expect(bus.replay(topic, 0)).toEqual({ kind: "gap", oldest: 3, latest: 5 });
    expect(bus.replay("session:nope", 0)).toEqual({ kind: "unknown_topic" });
  });

  const rename = (bus: InProcessBus, topics?: string[]) =>
    bus.publish("workspace.updated", { workspaceId: WS }, topics ? { topics } : {});

  test("a seq that was never given out here is a gap, not something up to date", async () => {
    const bus = new InProcessBus();
    for (let i = 0; i < 3; i++) await rename(bus);
    expect(bus.replay(`ws:${WS}`, 10)).toEqual({ kind: "gap", oldest: 1, latest: 3 });
    expect(bus.replay(`ws:${WS}`, 3)).toEqual({ kind: "events", events: [] });
  });

  test("a count that begins again is past every seq from before it", async () => {
    // Two lives of one api: the second has said more than the first had when the client went.
    let clock = 1_000;
    const life = () => new InProcessBus({ firstSeq: () => clock });
    const before = life();
    for (let i = 0; i < 3; i++) await rename(before);
    const seen = before.seq(`ws:${WS}`);
    clock = 9_000;
    const after = life();
    after.subscribeTopic(`ws:${WS}`, () => {});
    expect(after.quiet(`ws:${WS}`)).toBe(true);
    for (let i = 0; i < 6; i++) await rename(after);
    expect(after.quiet(`ws:${WS}`)).toBe(false);
    expect(after.replay(`ws:${WS}`, seen)).toEqual({ kind: "gap", oldest: 9_001, latest: 9_006 });
  });

  test("two topics heard as one are counted and replayed as one", async () => {
    const bus = new InProcessBus({ replayBuffer: 3 });
    const [everybody, ada] = [`ws:${WS}`, personalTopic(WS, USER)];
    const stream = [everybody, ada];
    const live: number[] = [];
    for (const topic of stream) bus.subscribeTopic(topic, () => void live.push(bus.seq(stream)));
    const order = [everybody, ada, everybody, ada, ada];
    const ids: string[] = [];
    for (const topic of order) ids.push((await rename(bus, [topic])).event.id);
    expect(live).toEqual([1, 2, 3, 4, 5]);
    // Somebody else hears the workspace's two, and nothing that says there were more.
    expect(bus.seq([everybody, personalTopic(WS, CHANNEL)])).toBe(2);
    const tail = bus.replay(stream, 1);
    expect(tail).toEqual({
      kind: "events",
      events: ids.slice(1).map((id, i) => ({ seq: i + 2, event: expect.objectContaining({ id }) })),
    });
    // One more of hers, and the first of hers is not kept: what came before that is a gap, though
    // the workspace's own buffer still has it.
    await rename(bus, [ada]);
    expect(bus.replay(stream, 1)).toEqual({ kind: "gap", oldest: 3, latest: 6 });
    expect(bus.replay(stream, 2).kind).toBe("events");
  });

  test("a router says where an event goes that names no topic, and no topic is an answer", async () => {
    const errors: unknown[] = [];
    const bus = new InProcessBus({ onError: (error) => errors.push(error) });
    let heard = 0;
    bus.subscribe("workspace.updated", () => void heard++);
    bus.route((_type, _payload, options) => [...(options.alsoFor ?? [])].map((one) => `x:${one}`));
    expect((await rename(bus)).event.topics).toEqual([]);
    expect((await rename(bus, ["a"])).event.topics).toEqual(["a"]);
    const also = await bus.publish(
      "workspace.updated",
      { workspaceId: WS },
      { alsoFor: ["ada", "ada"] },
    );
    expect(also.event.topics).toEqual(["x:ada"]);
    bus.route(async () => null);
    expect((await rename(bus)).event.topics).toEqual([`ws:${WS}`]);
    // Who may hear it could not be found out: then nobody does, and it still happened.
    bus.route(async () => {
      throw new Error("the database is away");
    });
    expect((await rename(bus)).event.topics).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(heard).toBe(5);
  });

  test("unsubscribe stops delivery", async () => {
    const bus = createBus();
    let count = 0;
    const off = bus.subscribe("workspace.updated", () => {
      count += 1;
    });
    await bus.publish("workspace.updated", { workspaceId: WS });
    off();
    await bus.publish("workspace.updated", { workspaceId: WS });
    expect(count).toBe(1);
  });

  test("topicsFor defaults to the workspace topic and dedupes explicit topics", () => {
    expect(topicsFor({ workspaceId: WS })).toEqual([`ws:${WS}`]);
    expect(topicsFor({ workspaceId: WS }, ["a", "a", "b"])).toEqual(["a", "b"]);
    expect(topicsFor({})).toEqual([]);
  });
});
