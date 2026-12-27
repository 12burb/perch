# @perch/bus

Typed in-process pub/sub over the `@perch/events` catalog (spec §3.1: no Redis by default; the Redis
adapter is a Phase 5 implementation of the same `Bus` interface).

```ts
const bus = createBus();
bus.subscribe("message.created", async (e) => { /* fan out, index, notify */ });
bus.subscribeTopic("channel:c1", (e, seq) => ws.send(envelope(e, seq)));
await bus.publish("message.created", payload, { topics: ["channel:c1", "ws:w1"], actor });
bus.replay("channel:c1", afterSeq); // { kind: "events" | "gap" | "unknown_topic" }
```

An event that names no topic goes where the router says (`bus.route`; the api's is
`apps/api/src/ws/audience.ts`, which asks who may read what the event is about), and to `ws:<workspaceId>`
without one. An empty list is no topic: subscribers in the process hear it, sockets do not.

What a client listens to may be several topics heard as one: `ws:<id>` on the wire is the workspace's
topic and the listener's own (`personalTopic`). `seq`, `quiet` and `replay` take such a list, and the seqs
add up, so everybody counts what they hear one by one. A topic's count starts at `firstSeq`, the time in
the api, so a count that begins again is past every seq given out before, and coming back with one of
those is a `gap` (ADR-0220).

Payloads are validated on publish; subscriber errors are reported through `onError` and never fail the
publisher; every topic keeps a per-topic `seq` and the last 1,000 events for WS resume (spec §7.2).
