/**
 * What has been said and has not arrived yet (spec §4 "persistent drafts", §5.2; ADR-0208).
 * Pressing Send puts a message here before anything goes over the network, and it leaves when the
 * api has answered with the message it became. Until then it is in this browser's storage, so it
 * outlives the channel, the page and the connection it was written on, and it is on screen, saying
 * how it stands.
 *
 * A channel's messages go one at a time, in the order they were said. With no answer the first one
 * waits and the rest wait behind it; a refusal is that message's alone, and the next one goes. Each
 * carries an id made here, so one that is sent again after its answer was lost is the same message.
 */
import { RequestFailed } from "../lib/api.ts";
import type { MessageRow } from "../lib/queries.ts";

export type Unsent = {
  /** A UUIDv7 made when Send was pressed. The message it becomes ends with the same characters. */
  clientId: string;
  /** Whose it is: a browser may be somebody else's next. */
  userId: string;
  workspaceId: string;
  channelId: string;
  /** The message it answers, when it is said in a thread. */
  threadRootId: string | null;
  /** With a reply: it goes to the channel as well. */
  inChannel: boolean;
  /**
   * In a new chat with a bot: which one. The first of a chat to arrive is the message the others
   * hang off, and until it has, this is the only name the chat has.
   */
  chat: string | null;
  text: string;
  /** Files said with it, or on their own; already uploaded. */
  files: MessageRow["files"];
  /** When Send was pressed. */
  at: number;
  /**
   * `waiting` for its turn, `sending`, `held` until there is a connection, `refused` until somebody
   * says what to do with it, and `sent` for the moment before the flow has the message itself.
   */
  state: "waiting" | "sending" | "held" | "refused" | "sent";
  /**
   * It has been tried and got no answer. It stays said so while it is tried again by itself, rather
   * than going back and forth on screen with every try.
   */
  stuck: boolean;
  /** What the api said when it refused; null when nothing was ever heard about it. */
  reason: string | null;
  sent: MessageRow | null;
};

export type SayInput = Pick<
  Unsent,
  "userId" | "workspaceId" | "channelId" | "threadRootId" | "chat" | "text"
> & {
  files?: Unsent["files"];
  inChannel?: boolean;
  /** Made beforehand by somebody who needs it first: a new chat is named after its first message. */
  clientId?: string;
};

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export type OutboxDeps = {
  /** Sends one and answers with the message it became. */
  post: (message: Unsent) => Promise<MessageRow>;
  storage: Store | null;
  now?: () => number;
  /** How long to wait before trying again without being told that the connection is back. */
  retryMs?: number;
};

const PREFIX = "perch.outbox.";
/**
 * After this long a message is not sent by itself any more when the page is opened again: what
 * somebody meant to say an hour ago is theirs to say now, or not.
 */
const STALE_MS = 60 * 60 * 1000;
const RETRY_MS = 3_000;
const RETRY_AT_MOST_MS = 60_000;
/** How often an api that fails is asked before the message is given back to its author. */
const TRIES = 4;
/** How long an arrived message is kept here for a flow that has not read it yet. */
const KEEP_SENT_MS = 30_000;

let lastMade = 0;

/**
 * A UUIDv7 (ADR-0025). Made by hand because `crypto.randomUUID` makes another kind and exists only
 * on https and localhost, and a Perch on a home network is on neither. No two of one page share a
 * millisecond, so their order is the order they were made in.
 */
export function newClientId(now = Date.now()): string {
  lastMade = Math.max(now, lastMade + 1);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  for (let i = 0, rest = lastMade; i < 6; i += 1, rest = Math.floor(rest / 256)) {
    bytes[5 - i] = rest % 256;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const group = (from: number, to: number) => hex.slice(from, to);
  return `${group(0, 8)}-${group(8, 12)}-${group(12, 16)}-${group(16, 20)}-${group(20, 32)}`;
}

/** The part of a message's id that is its client's: the last two groups. */
export function clientPart(id: string): string {
  return id.slice(19);
}

/** Whether a message in the flow is one that is still waiting for its answer here. */
export function became(row: MessageRow, unsent: Unsent): boolean {
  return (
    row.author_type === "user" &&
    row.author_id === unsent.userId &&
    clientPart(row.id) === clientPart(unsent.clientId)
  );
}

/**
 * What a proxy says for a Perch that is not there, while it is upgraded or started again. Nobody has
 * looked at the message, so it is as if there had been no answer.
 */
const NOBODY_THERE = [502, 503, 504];

/** An answer about the message itself. Anything else says only that it may not have arrived. */
function refusal(error: unknown): RequestFailed | null {
  if (!(error instanceof RequestFailed)) return null;
  return error.status < 500 && ![408, 425, 429].includes(error.status) ? error : null;
}

export class Outbox {
  private entries: Unsent[] = [];
  private userId: string | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly arrivals = new Set<(row: MessageRow) => void>();
  /** The channels with a message on its way. */
  private readonly running = new Set<string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failures = new Map<string, number>();
  /** What a channel's next message waits for (`after`). */
  private readonly first = new Map<string, Promise<unknown>>();
  /** The new chats that have started, and the message each began with. */
  private readonly roots = new Map<string, string>();

  constructor(private readonly deps: OutboxDeps) {}

  /** Whoever is signed in: what they had not sent goes out now, unless it has been too long. */
  open(userId: string): void {
    if (this.userId === userId) return;
    this.userId = userId;
    const known = new Set(this.entries.map((one) => one.clientId));
    const now = this.now();
    const kept = this.stored().filter((one) => one.userId === userId && !known.has(one.clientId));
    this.entries = [
      ...kept.map((one): Unsent => {
        const stale = now - one.at > STALE_MS;
        if (one.state === "refused") return one;
        return { ...one, state: stale ? "refused" : "waiting", reason: null };
      }),
      ...this.entries,
    ];
    this.changed();
    this.connected();
  }

  say(input: SayInput): string {
    const clientId = input.clientId ?? newClientId(this.now());
    // The chat it was meant for may have begun since: an upload takes its time.
    const threadRootId = input.threadRootId ?? (input.chat ? this.rootOf(input.chat) : null);
    const message: Unsent = {
      ...input,
      files: input.files ?? [],
      inChannel: input.inChannel ?? false,
      clientId,
      threadRootId,
      chat: threadRootId ? null : input.chat,
      at: this.now(),
      state: "waiting",
      stuck: false,
      reason: null,
      sent: null,
    };
    this.entries = [...this.entries, message];
    this.keep(message);
    this.changed();
    // What waits for a connection is ahead of this one, so this is a try for all of them.
    this.release(input.channelId);
    return clientId;
  }

  /**
   * What is said in a channel from here on counts on something that is being changed: it goes when
   * that is settled, either way. Two requests sent at once arrive in no order anybody can rely on.
   */
  after(channelId: string, change: Promise<unknown>): void {
    const settled = change
      .catch(() => {})
      .then(() => {
        if (this.first.get(channelId) === settled) this.first.delete(channelId);
      });
    this.first.set(channelId, settled);
  }

  /** Sends one again, and whatever waits in its channel for the same reason. */
  tryAgain(clientId: string): void {
    const message = this.entries.find((one) => one.clientId === clientId);
    if (!message) return;
    this.failures.delete(message.channelId);
    this.set(clientId, { state: "waiting", reason: null });
    // Asked for, so it is seen to happen.
    this.update((one) =>
      one.channelId === message.channelId && one.stuck ? { ...one, stuck: false } : one,
    );
    this.release(message.channelId);
  }

  discard(clientId: string): void {
    const message = this.entries.find((one) => one.clientId === clientId);
    this.drop(clientId);
    if (message) void this.drain(message.channelId);
  }

  /** The connection is back, as far as anybody can tell: everything that waited for it goes. */
  connected(): void {
    this.failures.clear();
    this.tryHeld();
  }

  /** Another try now, rather than when the next one is due. */
  tryHeld(): void {
    for (const channel of new Set(this.mine().map((one) => one.channelId))) this.release(channel);
  }

  /**
   * Another tab of this browser has sent a message or thrown it away, and storage has nothing of it
   * any more; or it has begun the chat that one of the messages here belongs to.
   */
  elsewhere(storageKey: string | null, value: string | null): void {
    if (!storageKey?.startsWith(PREFIX)) return;
    if (value === null) {
      this.drop(storageKey.slice(PREFIX.length));
      return;
    }
    const root = parsed(value)?.threadRootId;
    const known = this.entries.find((one) => PREFIX + one.clientId === storageKey);
    if (!root || !known?.chat || known.state === "sent") return;
    this.roots.set(known.chat, root);
    this.set(known.clientId, { threadRootId: root, chat: null });
  }

  /** The message a new chat began with, once it has one. */
  rootOf(chat: string): string | null {
    return this.roots.get(chat) ?? null;
  }

  snapshot = (): readonly Unsent[] => this.entries;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Hears each message as it arrives, before it leaves the box. */
  onArrival(listener: (row: MessageRow) => void): () => void {
    this.arrivals.add(listener);
    return () => this.arrivals.delete(listener);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private mine(): Unsent[] {
    return this.entries.filter((one) => one.userId === this.userId || this.userId === null);
  }

  /** The next message a channel may send: the rest of a new chat waits for the first of it. */
  private next(channelId: string): Unsent | undefined {
    const queue = this.mine().filter((one) => one.channelId === channelId);
    return queue.find(
      (one) =>
        one.state === "waiting" &&
        (one.chat === null || queue.find((other) => other.chat === one.chat) === one),
    );
  }

  private async drain(channelId: string): Promise<void> {
    if (this.running.has(channelId)) return;
    this.running.add(channelId);
    clearTimeout(this.retries.get(channelId));
    try {
      for (;;) {
        while (this.first.has(channelId)) await this.first.get(channelId);
        const next = this.next(channelId);
        if (!next) return;
        const { clientId } = next;
        this.set(clientId, { state: "sending", reason: null });
        try {
          this.arrived(next, await this.deps.post(next));
          this.failures.delete(channelId);
        } catch (error) {
          const failures = (this.failures.get(channelId) ?? 0) + 1;
          const answered = error instanceof RequestFailed && !NOBODY_THERE.includes(error.status);
          if (refusal(error) || (answered && failures >= TRIES)) {
            this.failures.delete(channelId);
            this.set(clientId, {
              state: "refused",
              reason: answered ? error.message : null,
            });
            continue;
          }
          this.failures.set(channelId, failures);
          this.hold(channelId, failures);
          return;
        }
      }
    } finally {
      this.running.delete(channelId);
    }
  }

  private arrived(message: Unsent, row: MessageRow): void {
    const root = row.thread_root_id ?? row.id;
    this.unkeep(message.clientId);
    if (message.chat) this.roots.set(message.chat, root);
    for (const listener of this.arrivals) listener(row);
    this.update((one) => {
      if (one.clientId === message.clientId) return { ...one, state: "sent", sent: row };
      return message.chat && one.chat === message.chat
        ? { ...one, threadRootId: root, chat: null }
        : one;
    });
    setTimeout(() => this.drop(message.clientId), KEEP_SENT_MS);
  }

  private hold(channelId: string, failures: number): void {
    this.update((one) =>
      one.channelId === channelId && (one.state === "waiting" || one.state === "sending")
        ? { ...one, state: "held", stuck: true }
        : one,
    );
    const wait = Math.min((this.deps.retryMs ?? RETRY_MS) * 2 ** (failures - 1), RETRY_AT_MOST_MS);
    this.retries.set(
      channelId,
      setTimeout(() => this.release(channelId), wait),
    );
  }

  /** What a channel holds is waiting for its turn again, in the order it was said. */
  private release(channelId: string): void {
    this.update((one) =>
      one.channelId === channelId && one.state === "held" ? { ...one, state: "waiting" } : one,
    );
    void this.drain(channelId);
  }

  private set(clientId: string, patch: Partial<Unsent>): void {
    this.update((one) => (one.clientId === clientId ? { ...one, ...patch } : one));
  }

  private update(change: (message: Unsent) => Unsent): void {
    const before = this.entries;
    this.entries = before.map(change);
    if (this.entries.every((one, index) => one === before[index])) {
      this.entries = before;
      return;
    }
    // What another page has to know: who it is for, where it goes, and whether it was refused.
    this.entries.forEach((one, index) => {
      if (one !== before[index] && one.state !== "sent") this.keep(one);
    });
    this.changed();
  }

  private drop(clientId: string): void {
    this.unkeep(clientId);
    const left = this.entries.filter((one) => one.clientId !== clientId);
    if (left.length === this.entries.length) return;
    this.entries = left;
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private keep(message: Unsent): void {
    try {
      this.deps.storage?.setItem(PREFIX + message.clientId, JSON.stringify(message));
    } catch {
      // storage full or unavailable: the message lives as long as this page does
    }
  }

  private unkeep(clientId: string): void {
    try {
      this.deps.storage?.removeItem(PREFIX + clientId);
    } catch {
      // storage unavailable: there is nothing in it
    }
  }

  /** What storage has, in the order it was said. Anything that is not a message is left alone. */
  private stored(): Unsent[] {
    const { storage } = this.deps;
    const found: Unsent[] = [];
    try {
      for (let i = 0; i < (storage?.length ?? 0); i += 1) {
        const key = storage?.key(i);
        if (!key?.startsWith(PREFIX)) continue;
        const message = parsed(storage?.getItem(key) ?? "");
        if (message && key === PREFIX + message.clientId) found.push(message);
      }
    } catch {
      return [];
    }
    return found.sort((a, b) => (a.clientId < b.clientId ? -1 : 1));
  }
}

/** The files of a message in storage. One from before a message could have several has its `file`. */
function filesOf(one: { files?: unknown; file?: unknown }): Unsent["files"] {
  const all: unknown[] = Array.isArray(one.files) ? one.files : [one.file];
  return all.filter(
    (file): file is Unsent["files"][number] =>
      typeof file === "object" && file !== null && "id" in file && typeof file.id === "string",
  );
}

/** A message as storage had it, checked by hand: Zod is not worth loading for one shape. */
function parsed(raw: string): Unsent | null {
  try {
    const one = JSON.parse(raw) as Partial<Unsent> | null;
    if (typeof one !== "object" || one === null) return null;
    const { clientId, userId, workspaceId, channelId, text, at } = one;
    if (![clientId, userId, workspaceId, channelId, text].every((v) => typeof v === "string")) {
      return null;
    }
    return {
      clientId: clientId as string,
      userId: userId as string,
      workspaceId: workspaceId as string,
      channelId: channelId as string,
      text: text as string,
      threadRootId: typeof one.threadRootId === "string" ? one.threadRootId : null,
      chat: typeof one.chat === "string" ? one.chat : null,
      inChannel: one.inChannel === true,
      files: filesOf(one),
      at: typeof at === "number" ? at : 0,
      state: one.state === "refused" ? "refused" : "waiting",
      stuck: false,
      reason: typeof one.reason === "string" ? one.reason : null,
      sent: null,
    };
  } catch {
    return null;
  }
}
