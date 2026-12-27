/**
 * The WebSocket server at /api/ws (spec §7.2): subscribe / unsubscribe / ping / typing / presence /
 * resume over the bus's per-topic seqs and replay buffer. One authenticated user per connection; every
 * topic is authorized on subscribe; events are fanned out as { type, topic, seq, ts, payload }.
 */
import { type Bus, personalTopic, type Stream, type Unsubscribe } from "@perch/bus";
import type { Db, User } from "@perch/db";
import {
  type BusEvent,
  WS_CONTROL_TYPES,
  WS_REPLAY_BUFFER,
  type WsClientOp,
  type WsServerEnvelope,
  wsClientOpSchema,
} from "@perch/events";
import type { ServerWebSocket } from "bun";
import type { Context } from "hono";
import { createBunWebSocket } from "hono/bun";
import type { WSContext } from "hono/ws";
import type { Logger } from "pino";
import type { CredentialWatch, HeldCredential } from "../auth/credential.ts";
import { type TokenScope, tokenAllows } from "../auth/token-gate.ts";
import type { AppEnv } from "../context.ts";
import { PresenceRegistry } from "./presence.ts";
import {
  authorizeTopic,
  findChannel,
  isChannelMember,
  type ParsedTopic,
  parseTopic,
  type TopicGrant,
} from "./topics.ts";

export type WsServerDeps = { bus: Bus; db: Db; log: Logger; credentials: CredentialWatch };

type Connection = {
  id: string;
  user: User;
  ws: WSContext<unknown>;
  /**
   * What the credential the socket was opened with allows (ADR-0162): a token's scopes, and the
   * one workspace it may be bound to. `null` is a topic that reaches past any one workspace.
   */
  allows: (scope: TokenScope, workspaceId: string | null) => boolean;
  /** The session or api token itself; the socket closes when it ends (ADR-0199). */
  credential: HeldCredential;
  /** topic → how to leave the bus topic, and the workspace whose membership opened it. */
  subscriptions: Map<string, { off: Unsubscribe; workspaceId: string | null }>;
  /** Workspaces this connection subscribed to (ws:<id>), for presence. */
  workspaces: Set<string>;
  lastTyping: Map<string, number>;
};

const TYPING_INTERVAL_MS = 1500;

export function createWsServer(deps: WsServerDeps) {
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const presence = new PresenceRegistry();
  const connections = new Map<string, Connection>();
  /** Counts the times anybody was taken out of anything; see `grantFor`. */
  let departures = 0;

  /**
   * A client that reads slower than it is written to is not sent the rest: past what a socket may
   * have waiting, a frame is dropped without a word. So it is hung up on, which it does notice, and
   * it asks for what it missed when it is back (ADR-0220). Hono's own `send` does not say what
   * became of a frame; Bun's does, with a 0. Nor does its `readyState` move on from what it was when
   * the socket opened, so that is Bun's as well: a socket that has closed is not a slow one.
   */
  function send(conn: Connection, envelope: WsServerEnvelope): void {
    const raw = conn.ws.raw as Pick<ServerWebSocket<unknown>, "readyState" | "send" | "terminate">;
    if (raw.readyState !== 1) return;
    if (raw.send(JSON.stringify(envelope)) !== 0) return;
    deps.log.warn({ connection: conn.id }, "a websocket client reads too slowly: closing it");
    raw.terminate();
  }

  /**
   * What a topic is on the bus. A workspace's is two there, and one stream to whoever listens: what
   * everybody in it hears, and what only this person may.
   */
  function streamOf(conn: Connection, topic: string): Stream {
    const parsed = parseTopic(topic);
    return parsed?.kind === "ws" ? [topic, personalTopic(parsed.id, conn.user.id)] : topic;
  }

  /** The topic is open. `quiet` when there was nothing on it that a page could have read too early. */
  function confirm(conn: Connection, topic: string): void {
    const stream = streamOf(conn, topic);
    const payload = { topic, ...(deps.bus.quiet(stream) ? { quiet: true } : {}) };
    control(conn, WS_CONTROL_TYPES.subscribed, payload, topic, deps.bus.seq(stream));
  }

  function control(conn: Connection, type: string, payload: unknown, topic = "", seq = 0): void {
    send(conn, { type, topic, seq, ts: new Date().toISOString(), payload });
  }

  function fail(conn: Connection, op: string, code: string, message: string, topic = ""): void {
    control(conn, WS_CONTROL_TYPES.error, { code, message, op }, topic);
  }

  function fanout(conn: Connection, topic: string, event: BusEvent, seq: number): void {
    // The envelope carries the payload only; the actor and request meta never leave the server.
    send(conn, { type: event.type, topic, seq, ts: event.ts, payload: event.payload });
  }

  /**
   * What the caller may hear, as of now. The database is asked, and answers take a moment: somebody
   * taken out of the workspace or the channel meanwhile had no subscription for that to close yet, so
   * the question is asked again (ADR-0199).
   */
  async function grantFor(conn: Connection, parsed: ParsedTopic): Promise<TopicGrant> {
    for (;;) {
      const before = departures;
      const grant = await authorizeTopic(deps.db, conn.user.id, parsed);
      if (!grant.allowed || departures === before) return grant;
    }
  }

  async function subscribe(conn: Connection, topics: string[]): Promise<void> {
    for (const topic of topics) {
      if (conn.subscriptions.has(topic)) {
        confirm(conn, topic);
        continue;
      }
      const parsed = parseTopic(topic);
      if (!parsed) {
        fail(conn, "subscribe", "validation", "topic must be <kind>:<id>", topic);
        continue;
      }
      const grant = await grantFor(conn, parsed);
      if (!grant.allowed) {
        fail(conn, "subscribe", grant.code, grant.message, topic);
        continue;
      }
      if (!conn.allows("read", grant.workspaceId)) {
        fail(conn, "subscribe", "not_found", `${parsed.kind} not found`, topic);
        continue;
      }
      // The answer took a while: the socket may have gone, or the same topic been asked for twice.
      // Subscribing anyway would leave a handler on the bus that nothing ever takes off.
      if (!connections.has(conn.id)) return;
      if (conn.subscriptions.has(topic)) {
        confirm(conn, topic);
        continue;
      }
      const stream = streamOf(conn, topic);
      const offs = (typeof stream === "string" ? [stream] : stream).map((one) =>
        deps.bus.subscribeTopic(one, (event) => fanout(conn, topic, event, deps.bus.seq(stream))),
      );
      const off = () => {
        for (const stop of offs) stop();
      };
      conn.subscriptions.set(topic, { off, workspaceId: grant.workspaceId });
      confirm(conn, topic);
      if (parsed.kind === "ws") {
        conn.workspaces.add(parsed.id);
        control(
          conn,
          WS_CONTROL_TYPES.presence_snapshot,
          { workspaceId: parsed.id, users: presence.snapshot(parsed.id) },
          topic,
          deps.bus.seq(stream),
        );
      }
    }
  }

  async function unsubscribe(conn: Connection, topics: string[]): Promise<void> {
    for (const topic of topics) {
      const subscription = conn.subscriptions.get(topic);
      if (!subscription) continue;
      subscription.off();
      conn.subscriptions.delete(topic);
      const parsed = parseTopic(topic);
      if (parsed?.kind === "ws") {
        conn.workspaces.delete(parsed.id);
        await leaveWorkspace(conn, parsed.id);
      }
      const seq = deps.bus.seq(streamOf(conn, topic));
      control(conn, WS_CONTROL_TYPES.unsubscribed, { topic }, topic, seq);
    }
  }

  async function setPresence(conn: Connection, status: "online" | "away"): Promise<void> {
    for (const workspaceId of conn.workspaces) {
      const change = presence.set(workspaceId, conn.user.id, conn.id, status);
      if (change) {
        await deps.bus.publish(
          "presence.changed",
          { workspaceId, userId: change.userId, status: change.status },
          { actor: { type: "user", id: conn.user.id } },
        );
      }
    }
  }

  async function leaveWorkspace(conn: Connection, workspaceId: string): Promise<void> {
    const change = presence.leave(workspaceId, conn.user.id, conn.id);
    if (change) {
      await deps.bus.publish(
        "presence.changed",
        { workspaceId, userId: change.userId, status: change.status },
        { actor: { type: "user", id: conn.user.id } },
      );
    }
  }

  async function typing(
    conn: Connection,
    op: Extract<WsClientOp, { op: "typing" }>,
  ): Promise<void> {
    const key = `${op.channelId}:${op.threadRootId ?? ""}`;
    const now = Date.now();
    if (now - (conn.lastTyping.get(key) ?? 0) < TYPING_INTERVAL_MS) return;
    conn.lastTyping.set(key, now);
    const topic = `channel:${op.channelId}`;
    const grant = await authorizeTopic(deps.db, conn.user.id, {
      kind: "channel",
      id: op.channelId,
      topic,
    });
    if (!grant.allowed || !grant.workspaceId || !conn.allows("write", grant.workspaceId)) {
      fail(conn, "typing", grant.allowed ? "not_found" : grant.code, "channel not found");
      return;
    }
    await deps.bus.publish(
      "typing",
      {
        workspaceId: grant.workspaceId,
        channelId: op.channelId,
        ...(op.threadRootId ? { threadRootId: op.threadRootId } : {}),
        memberType: "user",
        memberId: conn.user.id,
      },
      { actor: { type: "user", id: conn.user.id }, topics: [topic] },
    );
  }

  function resume(conn: Connection, op: Extract<WsClientOp, { op: "resume" }>): void {
    if (!conn.subscriptions.has(op.topic)) {
      fail(conn, "resume", "validation", "subscribe to the topic before resuming", op.topic);
      return;
    }
    const stream = streamOf(conn, op.topic);
    const latest = deps.bus.seq(stream);
    const result = deps.bus.replay(stream, op.after_seq);
    if (result.kind !== "events") {
      const oldest = result.kind === "gap" ? result.oldest : latest + 1;
      control(conn, WS_CONTROL_TYPES.resync, { oldest, latest }, op.topic, latest);
      return;
    }
    for (const { seq, event } of result.events) fanout(conn, op.topic, event, seq);
    control(
      conn,
      WS_CONTROL_TYPES.subscribed,
      { topic: op.topic, resumed: true, replayed: result.events.length },
      op.topic,
      latest,
    );
  }

  async function handle(conn: Connection, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail(conn, "?", "validation", "messages must be JSON");
      return;
    }
    const result = wsClientOpSchema.safeParse(parsed);
    if (!result.success) {
      const op =
        typeof (parsed as { op?: unknown })?.op === "string"
          ? String((parsed as { op: string }).op)
          : "?";
      fail(conn, op, "validation", result.error.issues.map((i) => i.message).join("; "));
      return;
    }
    const op = result.data;
    switch (op.op) {
      case "subscribe":
        return subscribe(conn, op.topics);
      case "unsubscribe":
        return unsubscribe(conn, op.topics);
      case "ping":
        control(conn, WS_CONTROL_TYPES.pong, { ts: op.ts ?? null });
        return;
      case "presence":
        return setPresence(conn, op.status);
      case "typing":
        return typing(conn, op);
      case "resume":
        resume(conn, op);
        return;
    }
  }

  async function close(conn: Connection): Promise<void> {
    connections.delete(conn.id);
    conn.credential.release();
    for (const { off } of conn.subscriptions.values()) off();
    conn.subscriptions.clear();
    for (const workspaceId of conn.workspaces) await leaveWorkspace(conn, workspaceId);
    conn.workspaces.clear();
  }

  /**
   * A topic is authorized when it is subscribed to, so the membership that opened it has to close
   * it again: somebody removed from a workspace hears nothing more from it on a socket they still
   * have open.
   */
  deps.bus.subscribe("member.removed", async (event) => {
    departures += 1;
    const { workspaceId, userId } = event.payload;
    for (const conn of connections.values()) {
      if (conn.user.id !== userId) continue;
      const topics = [...conn.subscriptions]
        .filter(([, subscription]) => subscription.workspaceId === workspaceId)
        .map(([topic]) => topic);
      await unsubscribe(conn, topics);
    }
  });

  /**
   * The same for a channel that is not the whole workspace's. The event names the channel and not
   * who left it, so everybody listening to it is looked at again.
   */
  deps.bus.subscribe("channel.updated", async (event) => {
    const { channelId, changes } = event.payload;
    if (!changes?.includes("members")) return;
    departures += 1;
    const topic = `channel:${channelId}`;
    const listening = [...connections.values()].filter((conn) => conn.subscriptions.has(topic));
    if (listening.length === 0) return;
    if ((await findChannel(deps.db, channelId))?.type === "public") return;
    for (const conn of listening) {
      if (await isChannelMember(deps.db, channelId, conn.user.id)) continue;
      await unsubscribe(conn, [topic]);
    }
  });

  /** The Hono handler for GET /api/ws; the caller must already be authenticated (checked in app.ts). */
  const handler = upgradeWebSocket((c: Context<AppEnv>) => {
    const user = c.get("user");
    const credential = c.get("credential");
    const log = c.get("log");
    let conn: Connection | undefined;
    return {
      onOpen(_evt, ws) {
        if (!user || !credential) {
          ws.close(1008, "authentication required");
          return;
        }
        conn = {
          id: Bun.randomUUIDv7(),
          user,
          ws,
          allows: (scope, workspaceId) => tokenAllows(c, scope, workspaceId),
          credential: deps.credentials.hold(credential, () =>
            ws.close(1008, "the session or token this was opened with has ended"),
          ),
          subscriptions: new Map(),
          workspaces: new Set(),
          lastTyping: new Map(),
        };
        connections.set(conn.id, conn);
        control(conn, WS_CONTROL_TYPES.hello, {
          userId: user.id,
          replayBuffer: WS_REPLAY_BUFFER,
          connectionId: conn.id,
        });
      },
      onMessage(evt) {
        if (!conn) return;
        const active = conn;
        const data = typeof evt.data === "string" ? evt.data : "";
        const act = async () => {
          if (await active.credential.good()) await handle(active, data);
        };
        act().catch((error: unknown) => {
          log.error({ err: error, connection: active.id }, "ws op failed");
          fail(active, "?", "internal", "internal error");
        });
      },
      onClose() {
        if (!conn) return;
        const closing = conn;
        conn = undefined;
        close(closing).catch((error: unknown) =>
          log.error({ err: error, connection: closing.id }, "ws close failed"),
        );
      },
    };
  });

  return {
    handler,
    websocket,
    /** The same upgrade helper, for other WebSocket routes served by this Bun.serve (/api/runner). */
    upgradeWebSocket,
    presence,
    /** Open connections (for /api/health details and tests). */
    get size() {
      return connections.size;
    },
  };
}

export type WsServer = ReturnType<typeof createWsServer>;
