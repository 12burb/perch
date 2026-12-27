/**
 * The credential a socket was opened with, and closing the socket when it ends (ADR-0199).
 *
 * A request is authenticated and over; a socket goes on for days. So a socket holds on to which
 * session or api token opened it, and is closed when that ends: at once when it is signed out or
 * revoked here, on the hour when a token has one, and otherwise as soon as somebody looks. The look
 * is taken before a client's op is acted on, and at every open socket once a minute, which is what
 * finds a row that went some other way. It is a look at the row itself: better-auth keeps the
 * session in the cookie for a few minutes, and one that another process ended, or that nobody told
 * better-auth of, still reads as good there.
 *
 * Nothing is asked of the database when an event is delivered.
 */
import type { Db } from "@perch/db";
import type { MiddlewareHandler } from "hono";
import type { Logger } from "pino";
import type { AppEnv } from "../context.ts";
import { PerchError } from "../errors.ts";
import { liveSessions, liveTokens } from "../repos/credentials.ts";

export type Credential =
  | { kind: "session"; id: string }
  | { kind: "token"; id: string; expiresAt: Date | null };

/** One socket's hold on its credential. */
export type HeldCredential = {
  /**
   * Whether it is still good, by a look taken now; it throws when the look does. When the answer is
   * no, the socket has already been told to close.
   *
   * With `everyMs`, for what comes too often to ask about each time and must not be lost, such as a
   * key pressed in a terminal: a look that recent will do, and the answer is no only once the
   * credential is known to be over. A look that fails, or has said nothing in that long, leaves it
   * not known: whoever asked goes on, and the next look that answers still closes the socket.
   */
  good(everyMs?: number): Promise<boolean>;
  /** The socket is gone: nothing more to watch. */
  release(): void;
};

type Holder = { credential: Credential; end: () => void };

const EVERY_MS = 60_000;
/** The longest a timer can wait; a token that ends later than this is the minute's look to find. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

const keyOf = (credential: Pick<Credential, "kind" | "id">) =>
  `${credential.kind}:${credential.id}`;

/** Waits until something has come to its end, whichever that is, or for `ms` at the most. */
async function settled(what: Promise<unknown>, ms: number): Promise<void> {
  let timer: Timer | undefined;
  await Promise.race([
    what.then(
      () => {},
      () => {},
    ),
    new Promise<void>((resolve) => {
      if (ms <= 0) resolve();
      else timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

export class CredentialWatch {
  private readonly holders = new Map<string, Set<Holder>>();
  private readonly timer: Timer;
  /** Looks at every open socket that are under way, and the one about to be. */
  private readonly looks = new Set<Promise<void>>();
  private soon: Timer | null = null;
  private stopped = false;

  constructor(
    private readonly deps: { db: Db; log: Logger },
    options: { everyMs?: number } = {},
  ) {
    this.timer = setInterval(() => this.look(), options.everyMs ?? EVERY_MS);
    this.timer.unref?.();
  }

  /** Whether a credential is good right now, by its own row. */
  async alive(credential: Credential): Promise<boolean> {
    return (await this.good([credential])).has(keyOf(credential));
  }

  /** Watches a socket's credential for as long as the socket is open; `close` is called once. */
  hold(credential: Credential, close: () => void): HeldCredential {
    const key = keyOf(credential);
    const holders = this.holders.get(key) ?? new Set();
    let over = false;
    let look: Promise<boolean> | null = null;
    let began = 0;
    let ended = 0;
    let expiry: Timer | null = null;
    const release = () => {
      over = true;
      if (expiry) clearTimeout(expiry);
      holders.delete(holder);
      if (holders.size === 0 && this.holders.get(key) === holders) this.holders.delete(key);
    };
    const holder: Holder = {
      credential,
      end: () => {
        if (over) return;
        release();
        close();
      },
    };
    this.holders.set(key, holders.add(holder));
    if (credential.kind === "token" && credential.expiresAt) {
      const left = credential.expiresAt.getTime() - Date.now();
      if (left <= LONGEST_TIMER_MS) {
        expiry = setTimeout(holder.end, Math.max(0, left));
        expiry.unref?.();
      }
    }
    const begin = () => {
      began = Date.now();
      look = this.alive(credential)
        .then((alive) => {
          if (!alive) holder.end();
          return alive;
        })
        .finally(() => {
          look = null;
          ended = Date.now();
        });
      return look;
    };
    return {
      release,
      good: async (everyMs) => {
        if (over) return false;
        // Ops that arrive together share one look, and so keep the order they came in.
        if (everyMs === undefined) return (await (look ?? begin())) && !over;
        if (!look && Date.now() - ended >= everyMs) begin();
        const left = began + everyMs - Date.now();
        if (look) await settled(look, left);
        return !over;
      },
    };
  }

  /** A session signed out, or a token revoked: every socket it opened closes now. */
  ended(kind: Credential["kind"], id: string): void {
    for (const holder of [...(this.holders.get(keyOf({ kind, id })) ?? [])]) holder.end();
  }

  /** Looks at every open socket's credential in a moment: however many ask at once, one look. */
  lookSoon(): void {
    if (this.stopped) return;
    this.soon ??= setTimeout(() => {
      this.soon = null;
      this.look();
    }, 0);
  }

  /** Looks at every credential an open socket holds, in one query a kind. */
  async lookAtAll(): Promise<void> {
    const held = [...this.holders.values()].flatMap((holders) => [...holders]);
    if (held.length === 0) return;
    const good = await this.good(held.map((holder) => holder.credential));
    for (const holder of held) if (!good.has(keyOf(holder.credential))) holder.end();
  }

  /** Stops looking; resolves when what is already under way has let go of the database. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    await Promise.all(this.looks);
  }

  private look(): void {
    const look = this.lookAtAll()
      .catch((error: unknown) => {
        // A database that does not answer is not a reason to close everybody's socket.
        this.deps.log.warn({ err: error }, "open sockets' credentials could not be looked at");
      })
      .finally(() => this.looks.delete(look));
    this.looks.add(look);
  }

  private async good(credentials: readonly Credential[]): Promise<Set<string>> {
    const now = new Date();
    const ids = (kind: Credential["kind"]) => [
      ...new Set(credentials.filter((one) => one.kind === kind).map((one) => one.id)),
    ];
    const [sessions, tokens] = [
      await liveSessions(this.deps.db, ids("session"), now),
      await liveTokens(this.deps.db, ids("token"), now),
    ];
    return new Set([
      ...sessions.map((id) => keyOf({ kind: "session", id })),
      ...tokens.map((id) => keyOf({ kind: "token", id })),
    ]);
  }
}

/**
 * For an upgrade: the credential's own row has to be there. A request with the cookie of a session
 * that ended elsewhere is let through for as long as better-auth's cookie cache says so (ADR-0210);
 * a socket opened on it would last for ever.
 */
export function requireLiveCredential(watch: CredentialWatch): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const credential = c.get("credential");
    if (!credential || !(await watch.alive(credential))) {
      throw PerchError.forbidden("authentication required", { reason: "unauthenticated" });
    }
    await next();
  };
}
