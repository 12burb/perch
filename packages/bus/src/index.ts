/**
 * @perch/bus: typed in-process pub/sub over the spec §7.7 catalog, with per-topic sequence numbers and a
 * replay buffer of the last WS_REPLAY_BUFFER events per topic (spec §7.2). The Redis adapter for
 * multi-node is a Phase 5 implementation of the same `Bus` interface (ADR-0005).
 */
import {
  type Actor,
  type BusEvent,
  type BusEventName,
  type BusPayload,
  type EventMeta,
  parseBusPayload,
  WS_REPLAY_BUFFER,
} from "@perch/events";

export type Unsubscribe = () => void;

export type EventHandler<T extends BusEventName = BusEventName> = (
  event: BusEvent<T>,
) => void | Promise<void>;

export type TopicHandler = (event: BusEvent, seq: number) => void | Promise<void>;

export type PublishOptions = {
  actor?: Actor;
  /** Request id and client ip for the audit log. */
  meta?: EventMeta;
  /**
   * WS topics to fan out to, and an empty list for none. Without it the router decides (`route`), and
   * without a word from that it is ws:<workspaceId>, when the payload has a workspaceId.
   */
  topics?: string[];
  /** People the event is for besides those the router finds: whoever has just been taken out. */
  alsoFor?: readonly string[];
  /** Override the event id (uuid v7 by default). */
  id?: string;
};

export type PublishResult = {
  event: BusEvent;
  /** The seq assigned per topic. */
  seqs: Record<string, number>;
};

/**
 * What a client listens to under one name: a topic, or several that are heard as one. The seqs of
 * several add up, so whoever hears all of them counts one by one, however much others heard.
 */
export type Stream = string | readonly string[];

/**
 * What one person hears of a workspace besides `ws:<id>`: whatever was said where not everybody may
 * listen. On the wire it is a part of `ws:<id>`; nobody can subscribe to it by name.
 */
export function personalTopic(workspaceId: string, userId: string): string {
  return `ws:${workspaceId}/${userId}`;
}

/** Which topics an event is for that named none; null for its workspace's, which is the default. */
export type EventRouter = (
  type: BusEventName,
  payload: unknown,
  options: PublishOptions,
) => string[] | null | Promise<string[] | null>;

export type ReplayResult =
  | { kind: "events"; events: Array<{ seq: number; event: BusEvent }> }
  /** What followed after_seq is not kept, or after_seq was never given out here: refetch. */
  | { kind: "gap"; oldest: number; latest: number }
  | { kind: "unknown_topic" };

export interface Bus {
  /** Validates the payload, stamps the envelope, assigns per-topic seqs, and delivers to subscribers. */
  publish<T extends BusEventName>(
    type: T,
    payload: BusPayload<T>,
    options?: PublishOptions,
  ): Promise<PublishResult>;
  /** Subscribe to one event type, or to everything with "*". */
  subscribe<T extends BusEventName>(type: T, handler: EventHandler<T>): Unsubscribe;
  subscribe(type: "*", handler: EventHandler): Unsubscribe;
  /** Subscribe to a WS topic (ws:<id>, channel:<id>, session:<id>, inbox:<user>). */
  subscribeTopic(topic: string, handler: TopicHandler): Unsubscribe;
  /** Says which topics events go to that do not name any (one router; the last one set). */
  route(router: EventRouter): void;
  /** Latest seq on a stream (0 when it has never been published on or listened to). */
  seq(stream: Stream): number;
  /** Whether nothing has been published on a stream since its count began. */
  quiet(stream: Stream): boolean;
  /** Events after `afterSeq` on a stream, from the replay buffer. */
  replay(stream: Stream, afterSeq: number): ReplayResult;
}

/** Topics kept at once by default: a busy instance's sessions in a day, with room to spare. */
export const MAX_TOPICS = 5000;

export type InProcessBusOptions = {
  replayBuffer?: number;
  /**
   * How many topics keep a replay buffer at once (ADR-0165). Every session publishes on a topic of
   * its own and nothing ever un-publishes, so without a bound the api's memory grew by one buffer
   * per session for the life of the process. Past the bound, the topic with nobody subscribed
   * whose last event is oldest is forgotten; a client that comes back to it is told of a gap.
   */
  maxTopics?: number;
  /**
   * What a topic's count starts from: the time, so a count that begins again (the api restarted, the
   * topic was forgotten) is past every seq the one before it gave out, and a client that comes back
   * with one of those is told of a gap (ADR-0220).
   */
  firstSeq?: () => number;
  /** Called when a subscriber throws; publishing never fails because a subscriber did. */
  onError?: (error: unknown, event: BusEvent) => void;
  now?: () => Date;
  newId?: () => string;
};

type TopicState = {
  /** The publish counter at its last event, for choosing which topic to forget. */
  touched: number;
  seq: number;
  /** The seq its count began at. */
  base: number;
  /** `order` is the publish counter's, which is how the events of several topics are put in line. */
  buffer: Array<{ order: number; event: BusEvent }>;
  /** The order of the last event the buffer has let go of. */
  forgotten: number;
  handlers: Set<TopicHandler>;
};

export function topicsFor(payload: unknown, explicit?: string[]): string[] {
  if (explicit) return [...new Set(explicit)];
  const workspaceId = (payload as { workspaceId?: unknown })?.workspaceId;
  return typeof workspaceId === "string" ? [`ws:${workspaceId}`] : [];
}

export class InProcessBus implements Bus {
  private readonly typeHandlers = new Map<string, Set<EventHandler>>();
  private readonly topics = new Map<string, TopicState>();
  private readonly replayBuffer: number;
  private readonly maxTopics: number;
  private readonly firstSeq: () => number;
  private router: EventRouter | null = null;
  private publishes = 0;
  private readonly onError: (error: unknown, event: BusEvent) => void;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: InProcessBusOptions = {}) {
    this.replayBuffer = options.replayBuffer ?? WS_REPLAY_BUFFER;
    this.maxTopics = options.maxTopics ?? MAX_TOPICS;
    this.firstSeq = options.firstSeq ?? (() => 0);
    this.onError =
      options.onError ??
      ((error, event) => {
        console.error(`[bus] subscriber failed for ${event.type}:`, error);
      });
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => Bun.randomUUIDv7());
  }

  async publish<T extends BusEventName>(
    type: T,
    payload: BusPayload<T>,
    options: PublishOptions = {},
  ): Promise<PublishResult> {
    const parsed = parseBusPayload(type, payload);
    const event: BusEvent<T> = {
      id: options.id ?? this.newId(),
      type,
      ts: this.now().toISOString(),
      payload: parsed,
      topics: [],
      ...(options.actor ? { actor: options.actor } : {}),
      ...(options.meta ? { meta: options.meta } : {}),
    };
    if (!options.topics && this.router) {
      try {
        // Waited for only when it has to look something up: most events are as synchronous as before.
        const routed = this.router(type, parsed, options);
        event.topics = topicsFor(
          parsed,
          (routed instanceof Promise ? await routed : routed) ?? undefined,
        );
      } catch (error) {
        // Who may hear it is not known, so on a socket nobody does.
        this.onError(error, event);
      }
    } else {
      event.topics = topicsFor(parsed, options.topics);
    }
    const { topics } = event;

    const seqs: Record<string, number> = {};
    const deliveries: Array<Promise<void>> = [];
    for (const topic of topics) {
      const state = this.topic(topic);
      state.seq += 1;
      const seq = state.seq;
      seqs[topic] = seq;
      state.buffer.push({ order: state.touched, event });
      if (state.buffer.length > this.replayBuffer) {
        const gone = state.buffer.splice(0, state.buffer.length - this.replayBuffer);
        state.forgotten = gone.at(-1)?.order ?? state.forgotten;
      }
      for (const handler of state.handlers)
        deliveries.push(this.deliver(() => handler(event, seq), event));
    }
    for (const handler of this.typeHandlers.get(type) ?? []) {
      deliveries.push(this.deliver(() => (handler as EventHandler<T>)(event), event));
    }
    for (const handler of this.typeHandlers.get("*") ?? []) {
      deliveries.push(this.deliver(() => handler(event), event));
    }
    await Promise.all(deliveries);
    return { event, seqs };
  }

  subscribe(type: string, handler: EventHandler): Unsubscribe {
    let set = this.typeHandlers.get(type);
    if (!set) {
      set = new Set();
      this.typeHandlers.set(type, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  subscribeTopic(topic: string, handler: TopicHandler): Unsubscribe {
    const state = this.topic(topic);
    state.handlers.add(handler);
    return () => {
      state.handlers.delete(handler);
    };
  }

  route(router: EventRouter): void {
    this.router = router;
  }

  seq(stream: Stream): number {
    return this.statesOf(stream).reduce((sum, state) => sum + state.seq, 0);
  }

  quiet(stream: Stream): boolean {
    return this.statesOf(stream).every((state) => state.seq === state.base);
  }

  replay(stream: Stream, afterSeq: number): ReplayResult {
    const states = this.statesOf(stream);
    if (states.length === 0) return { kind: "unknown_topic" };
    const latest = states.reduce((sum, state) => sum + state.seq, 0);
    // Where one buffer has let something go, what another kept from before that is no whole story.
    const after = Math.max(...states.map((state) => state.forgotten));
    const kept = states
      .flatMap((state) => state.buffer.filter(({ order }) => order > after))
      .sort((a, b) => a.order - b.order);
    const missed = latest - afterSeq;
    if (missed < 0 || missed > kept.length) {
      return { kind: "gap", oldest: latest - kept.length + 1, latest };
    }
    return {
      kind: "events",
      events: kept
        .slice(kept.length - missed)
        .map(({ event }, index) => ({ seq: afterSeq + 1 + index, event })),
    };
  }

  private statesOf(stream: Stream): TopicState[] {
    return (typeof stream === "string" ? [stream] : stream).flatMap(
      (topic) => this.topics.get(topic) ?? [],
    );
  }

  private topic(topic: string): TopicState {
    let state = this.topics.get(topic);
    if (!state) {
      if (this.topics.size >= this.maxTopics) this.forgetOne();
      const base = this.firstSeq();
      state = {
        seq: base,
        base,
        buffer: [],
        forgotten: 0,
        handlers: new Set(),
        touched: ++this.publishes,
      };
      this.topics.set(topic, state);
    } else {
      state.touched = ++this.publishes;
    }
    return state;
  }

  /** The topic with nobody subscribed whose last event is oldest; nothing, when all are live. */
  private forgetOne(): void {
    let oldest: [string, TopicState] | null = null;
    for (const entry of this.topics) {
      if (entry[1].handlers.size > 0) continue;
      if (!oldest || entry[1].touched < oldest[1].touched) oldest = entry;
    }
    if (oldest) this.topics.delete(oldest[0]);
  }

  private async deliver(run: () => void | Promise<void>, event: BusEvent): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.onError(error, event);
    }
  }
}

export function createBus(options?: InProcessBusOptions): Bus {
  return new InProcessBus(options);
}
