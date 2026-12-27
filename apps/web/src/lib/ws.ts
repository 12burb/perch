/**
 * The /api/ws client (spec §7.2): one socket per tab, topic subscriptions with per-topic seqs,
 * resume after a reconnect, presence heartbeat, and a presence store React can subscribe to.
 */
import type { WsClientOp, WsServerEnvelope } from "@perch/events";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

type Listener = (envelope: WsServerEnvelope) => void;
type PresenceStatus = "online" | "away";
export type PresenceMap = ReadonlyMap<string, PresenceStatus>;

const EMPTY: PresenceMap = new Map();

export class PerchSocket {
  private socket: WebSocket | null = null;
  /** Topic → the last seq seen on it; null until the api has confirmed the subscription once. */
  private readonly topics = new Map<string, number | null>();
  /** After a reconnect: topic → the seq to resume from, until the api has replayed what follows. */
  private readonly resumeFrom = new Map<string, number>();
  private readonly listeners = new Set<Listener>();
  private readonly firstListeners = new Set<(topic: string) => void>();
  private readonly presence = new Map<string, Map<string, PresenceStatus>>();
  private readonly presenceListeners = new Set<() => void>();
  private snapshots = new Map<string, PresenceMap>();
  private status: PresenceStatus = "online";
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly url: string) {}

  start(): void {
    this.stopped = false;
    this.connect();
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.socket?.close();
    this.socket = null;
  }

  subscribe(topic: string): void {
    if (this.topics.has(topic)) return;
    this.topics.set(topic, null);
    this.send({ op: "subscribe", topics: [topic] });
  }

  unsubscribe(topic: string): void {
    if (!this.topics.delete(topic)) return;
    this.resumeFrom.delete(topic);
    this.send({ op: "unsubscribe", topics: [topic] });
    const workspaceId = topic.startsWith("ws:") ? topic.slice(3) : null;
    if (workspaceId) {
      this.presence.delete(workspaceId);
      this.bumpPresence(workspaceId);
    }
  }

  typing(channelId: string, threadRootId?: string): void {
    this.send({ op: "typing", channelId, ...(threadRootId ? { threadRootId } : {}) });
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The first time the api confirms a topic, when something had been published on it already. What
   * this page read before that moment may be older than an event it was not yet told about.
   */
  onFirstHeard(listener: (topic: string) => void): () => void {
    this.firstListeners.add(listener);
    return () => this.firstListeners.delete(listener);
  }

  /** React external store: who is online or away in a workspace. */
  presenceOf(workspaceId: string): PresenceMap {
    return this.snapshots.get(workspaceId) ?? EMPTY;
  }

  onPresence(listener: () => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  private readonly onVisibility = () => {
    this.status = document.visibilityState === "hidden" ? "away" : "online";
    this.send({ op: "presence", status: this.status });
  };

  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.attempt = 0;
      // Re-subscribe everything. The api authorizes each topic against the database first, so the
      // resume and the presence wait for its `subscribed` (see `confirmed`): sent now, they would
      // be handled before there is a subscription, and refused or lost.
      for (const [topic, seq] of this.topics) {
        // One still there was never answered (the socket dropped again first): it is the older gap.
        if (seq !== null && !this.resumeFrom.has(topic)) this.resumeFrom.set(topic, seq);
        this.send({ op: "subscribe", topics: [topic] });
      }
    });
    socket.addEventListener("message", (event) => {
      const envelope = JSON.parse(String(event.data)) as WsServerEnvelope;
      this.handle(envelope);
    });
    socket.addEventListener("close", () => {
      if (this.socket === socket) this.socket = null;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 500 * 2 ** this.attempt++);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private send(op: WsClientOp): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(op));
  }

  /**
   * The api confirmed a subscription: say who is here, and after a reconnect ask for what was
   * missed. A seq lower than the one this tab had means that the count began again, so nothing the
   * api can replay covers the gap: that is a resync like any other.
   */
  private confirmed(envelope: WsServerEnvelope): void {
    const { topic, seq } = envelope;
    const { quiet } = envelope.payload as { quiet?: boolean };
    if (!this.topics.has(topic)) return;
    if (topic.startsWith("ws:")) this.send({ op: "presence", status: this.status });
    const since = this.resumeFrom.get(topic);
    if (since !== undefined && seq > since) {
      this.send({ op: "resume", topic, after_seq: since });
      return;
    }
    this.resumeFrom.delete(topic);
    const first = this.topics.get(topic) === null;
    this.topics.set(topic, seq);
    if (first && seq > 0 && !quiet) for (const listener of this.firstListeners) listener(topic);
    if (since !== undefined && seq < since) {
      this.handle({ ...envelope, type: "resync", payload: { oldest: seq + 1, latest: seq } });
    }
  }

  private handle(envelope: WsServerEnvelope): void {
    if (envelope.type === "subscribed") {
      const { resumed } = envelope.payload as { resumed?: boolean };
      if (resumed) this.resumeFrom.delete(envelope.topic);
      else this.confirmed(envelope);
    } else if (envelope.seq > 0 && this.topics.has(envelope.topic)) {
      const known = this.topics.get(envelope.topic) ?? null;
      const seen = known ?? 0;
      // Every event has the seq after the last. One that does not says that some went missing on
      // the way, and they are asked for; while a replay is on its way, it has them already.
      const skipped = known !== null && envelope.seq > seen + 1 && envelope.type !== "resync";
      if (skipped && !this.resumeFrom.has(envelope.topic)) {
        this.resumeFrom.set(envelope.topic, seen);
        this.send({ op: "resume", topic: envelope.topic, after_seq: seen });
      }
      if (envelope.seq > seen) this.topics.set(envelope.topic, envelope.seq);
    }
    if (envelope.type === "presence_snapshot") {
      const payload = envelope.payload as {
        workspaceId: string;
        users: Array<{ userId: string; status: PresenceStatus }>;
      };
      this.presence.set(
        payload.workspaceId,
        new Map(payload.users.map((u) => [u.userId, u.status])),
      );
      this.bumpPresence(payload.workspaceId);
    } else if (envelope.type === "presence.changed") {
      const payload = envelope.payload as {
        workspaceId: string;
        userId: string;
        status: PresenceStatus | "offline";
      };
      const users = this.presence.get(payload.workspaceId) ?? new Map<string, PresenceStatus>();
      if (payload.status === "offline") users.delete(payload.userId);
      else users.set(payload.userId, payload.status);
      this.presence.set(payload.workspaceId, users);
      this.bumpPresence(payload.workspaceId);
    } else if (envelope.type === "resync") {
      // The replay buffer no longer covers what this tab missed: `refetchOnResync` reads it again.
      this.resumeFrom.delete(envelope.topic);
      this.topics.set(envelope.topic, envelope.seq);
    }
    for (const listener of this.listeners) listener(envelope);
  }

  private bumpPresence(workspaceId: string): void {
    const users = this.presence.get(workspaceId);
    const next = new Map(this.snapshots);
    if (users) next.set(workspaceId, new Map(users));
    else next.delete(workspaceId);
    this.snapshots = next;
    for (const listener of this.presenceListeners) listener();
  }
}

/** Whether a query is about what a topic says: a workspace's own reads, or a person's inbox. */
function isAbout(topic: string, queryKey: readonly unknown[]): boolean {
  const id = topic.slice(topic.indexOf(":") + 1);
  if (topic.startsWith("ws:")) return queryKey.includes(id);
  // A session's pane reads its own topic again whenever it is confirmed.
  return topic.startsWith("inbox:") && queryKey[0] === "inbox";
}

/**
 * Reads once more what a page had read before a topic was first confirmed. A page asks over REST as
 * it opens, and hears events only from a few round trips later: whatever was published in between
 * is in neither. A read that is still out may have been answered from before it as well, so it is
 * read again when it has landed; and one that failed is made again, now that Perch answers.
 */
function readAgain(queryClient: QueryClient, topic: string): void {
  const about = queryClient
    .getQueryCache()
    .findAll({ predicate: (query) => isAbout(topic, query.queryKey) });
  for (const query of about) {
    const again = () => queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
    if (query.state.fetchStatus === "fetching") void query.fetch().then(again, again);
    else if (query.state.status !== "pending") void again();
  }
}

/**
 * What a `resync` asks of the page (spec §7.2: "the client must refetch through REST"): every
 * query on screen is read again, since any of them may be about something this tab never heard. And
 * the same, once, for what was read before a topic was first listened to.
 */
export function refetchOnResync(socket: PerchSocket, queryClient: QueryClient): () => void {
  const offFirst = socket.onFirstHeard((topic) => readAgain(queryClient, topic));
  const off = socket.onEvent((envelope) => {
    if (envelope.type === "resync") void queryClient.invalidateQueries();
  });
  return () => {
    off();
    offFirst();
  };
}

let shared: PerchSocket | null = null;

/** The tab's socket; created on first use. */
export function getSocket(): PerchSocket {
  if (!shared) {
    const url = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/api/ws`;
    shared = new PerchSocket(url);
    shared.start();
  }
  return shared;
}

export function resetSocket(): void {
  shared?.stop();
  shared = null;
}

/** Presence in a workspace, kept subscribed while a component uses it. */
export function usePresence(workspaceId: string): PresenceMap {
  const socket = getSocket();
  socket.subscribe(`ws:${workspaceId}`);
  return useSyncExternalStore(
    (listener) => socket.onPresence(listener),
    () => socket.presenceOf(workspaceId),
    () => EMPTY,
  );
}
