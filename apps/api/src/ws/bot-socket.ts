/**
 * Socket mode (spec §7.3 "Events via wss:///api/bot/socket or HMAC-signed webhook"; task 2.19).
 *
 * A bot connects with its own token and is told what happens where it is installed, as far as the
 * token's scopes go (ADR-0198). There is no subscribe op: a bot's subscription is its installs,
 * decided by the people who put it in a channel, and a socket that could ask for more than that
 * would be a second permission system.
 *
 * The transport subscribes to `@perch/bots`' seam rather than the bus, and asks `deliversTo` who
 * hears what, so any transport added later sees exactly the same events in the same shape. The
 * socket is the only one: §7.3's HMAC-signed webhook is not built (ADR-0176).
 */
import { type BotEvent, deliversTo } from "@perch/bots";
import type { Context } from "hono";
import type { AppEnv, Deps } from "../context.ts";
import type { BotCaller } from "../services/bot-api.ts";
import type { WsServer } from "./server.ts";

type Socket = { send: (data: string) => void; close: (code?: number, reason?: string) => void };

/** One open socket: who it speaks for, and what it is still being told, in order. */
type Connected = { caller: BotCaller; ws: Socket; telling: Promise<void> };

export type BotSocketServer = {
  handler: WsServer["handler"];
  /** Connected bots, for /api/health and tests. */
  readonly size: number;
  close: () => void;
};

export function createBotSocket(deps: Deps, ws: WsServer): BotSocketServer {
  const connections = new Map<string, Connected>();

  /**
   * One event to one socket. The token is looked at again first: a socket stays open for days, and
   * revoking the token, or switching the bot off, has to be the end of what it hears.
   */
  const tell = async (id: string, conn: Connected, event: BotEvent): Promise<void> => {
    if (!connections.has(id)) return;
    if (!(await deps.botApi.stillGood(conn.caller))) {
      connections.delete(id);
      conn.ws.close(1008, "that bot token is no longer good");
      return;
    }
    conn.ws.send(JSON.stringify({ type: event.type, ts: event.ts, payload: event.payload }));
  };

  const stop = deps.botEvents.subscribe((event: BotEvent) => {
    for (const [id, conn] of connections) {
      const { bot, scopes } = conn.caller;
      // A workspace's news goes to its own bots only; anything addressed, to the bot it names; and
      // either only to a token minted to read it.
      if (!deliversTo(event, { id: bot.id, workspaceId: bot.workspaceId, scopes })) continue;
      conn.telling = conn.telling
        .then(() => tell(id, conn, event))
        .catch((error: unknown) => {
          deps.log.warn({ err: error, botId: bot.id }, "a bot socket would not take an event");
        });
    }
  });

  const handler = ws.upgradeWebSocket((c: Context<AppEnv>) => {
    // The token is a query parameter because a browser's WebSocket cannot set a header, and an
    // external bot is a program that may be running in one.
    const url = new URL(c.req.url);
    const bearer =
      url.searchParams.get("token") ??
      (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
    let id: string | null = null;
    let closed = false;
    return {
      async onOpen(_evt, socket) {
        const caller = await deps.botApi.caller(bearer).catch(() => null);
        if (!caller) {
          socket.close(1008, "a valid bot token is required");
          return;
        }
        // It may have hung up while its token was being looked at.
        if (closed) return;
        id = Bun.randomUUIDv7();
        connections.set(id, {
          caller,
          ws: socket as unknown as Socket,
          telling: Promise.resolve(),
        });
        socket.send(
          JSON.stringify({
            type: "hello",
            ts: new Date().toISOString(),
            payload: {
              bot_id: caller.bot.id,
              handle: caller.bot.handle,
              workspace_id: caller.bot.workspaceId,
              scopes: caller.scopes,
            },
          }),
        );
      },
      onMessage(evt, socket) {
        // The only thing a bot may say on the socket is "still here".
        const raw = typeof evt.data === "string" ? evt.data : "";
        if (raw.includes("ping")) {
          socket.send(JSON.stringify({ type: "pong", ts: new Date().toISOString(), payload: {} }));
        }
      },
      onClose() {
        closed = true;
        if (id) connections.delete(id);
        id = null;
      },
    };
  });

  return {
    handler,
    get size() {
      return connections.size;
    },
    close: () => {
      stop();
      for (const conn of connections.values()) conn.ws.close(1001, "api shutting down");
      connections.clear();
    },
  };
}
