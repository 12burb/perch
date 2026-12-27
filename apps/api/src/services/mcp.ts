/**
 * The MCP gateway (spec §3.5, §7.5; task 1.17): Perch exposes each connection as a Streamable HTTP
 * MCP server at `/mcp/{connectionId}`, and stands in the middle so an agent never holds a
 * credential.
 *
 * The invariant (AGENTS.md §1.6): "downstream consumers never see raw tokens". A session is given a
 * URL and a token of Perch's own minting — good for that session, that workspace, and nothing else.
 * The connection's real token is attached here, on the upstream call, and goes no further.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Bus } from "@perch/bus";
import {
  allowed,
  argsHash,
  callUpstreamTool,
  listUpstreamTools,
  type McpFailure,
  mcpFailure,
  mcpTokenHeaders,
  mcpUrlOf,
  openUpstream,
  permits,
  type UpstreamTool,
} from "@perch/connect";
import type { CodingSession, Connection, Db } from "@perch/db";
import type { SessionMcpServer } from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { getChannel } from "../repos/channels.ts";
import {
  deleteEndedSessionGrants,
  deleteSessionGrants,
  findGrant,
  upsertGrant,
} from "../repos/connections.ts";
import { getSession } from "../repos/sessions.ts";
import type { ConnectionsService } from "./connections.ts";

const encoder = new TextEncoder();

/** What a gateway token says: who is calling, for which workspace, until when. */
export type ToolTokenClaims = {
  ws: string;
  /** The person the session runs as, or the bot when it runs as one (ADR-0196). */
  user: string;
  /** The session this was minted for. The token ends with it, and with the hours it has. */
  session: string;
  exp: number;
};

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** How long a session's gateway token is good for. Long enough for a turn, short enough to matter. */
export const TOOL_TOKEN_MS = 12 * 60 * 60_000;

export async function mintToolToken(secret: string, claims: ToolTokenClaims): Promise<string> {
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function verifyToolToken(
  secret: string,
  token: string,
  now: number = Date.now(),
): Promise<ToolTokenClaims | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const signature = fromBase64Url(token.slice(dot + 1));
  const payloadBytes = fromBase64Url(payload);
  if (!signature || !payloadBytes) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await key(secret),
    signature,
    encoder.encode(payload),
  );
  if (!valid) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(payloadBytes)) as ToolTokenClaims;
    if (typeof claims.exp !== "number" || claims.exp < now) return null;
    if (!claims.ws || !claims.user || !claims.session) return null;
    return claims;
  } catch {
    return null;
  }
}

/** How long a tool call may take when nobody says otherwise: PERCH_TOOL_CALL_MINUTES. */
export const TOOL_CALL_MS = 10 * 60_000;

/** An error as whoever called a tool reads it: which server, and what to make of it. */
export function toolFailure(
  error: unknown,
  what: { server: string; tool?: string; limitMs: number },
): PerchError {
  if (error instanceof PerchError) return error;
  const { failure, status, message } = mcpFailure(error);
  const said = message.length > 500 ? `${message.slice(0, 500)}…` : message;
  const details = { reason: failure };
  if (failure === "timed_out") {
    const minutes = what.limitMs / 60_000;
    const limit = minutes < 1 ? `${Math.round(what.limitMs / 1000)} s` : `${minutes} min`;
    return new PerchError(
      "upstream_failed",
      `${what.tool} gave no answer in ${limit}, so Perch stopped waiting and told ${what.server} to cancel it. It may have been done all the same: look before asking for it again`,
      details,
      504,
    );
  }
  if (status === 401) {
    return new PerchError(
      "upstream_failed",
      `${what.server} does not accept this connection's sign-in (401); it has to be connected again in Settings, Connections`,
      details,
      502,
    );
  }
  const text =
    failure === "refused"
      ? `${what.server} refused${what.tool ? ` ${what.tool}` : ""}: ${said}`
      : `${what.server} could not be reached: ${said}`;
  return new PerchError("upstream_failed", text, details, 502);
}

/** What the audit log says of a call that threw: nothing Perch raised itself reached the provider. */
export function toolOutcome(error: unknown): McpFailure {
  return error instanceof PerchError ? "unreachable" : mcpFailure(error).failure;
}

/** What it says of an answer. A tool that would not is a result like any other, marked `isError`. */
export function answerOutcome(result: unknown): "ok" | "refused" {
  return (result as { isError?: unknown } | null)?.isError === true ? "refused" : "ok";
}

export type McpDeps = {
  db: Db;
  bus: Bus;
  log: Logger;
  connections: ConnectionsService;
  /** Signs the tokens a session carries to the gateway. */
  secret: string;
  publicUrl: string;
  /** Perch as a process on this machine reaches it, for an agent of the in-process runner. */
  localUrl?: string;
  /** The longest a tool call may take; `TOOL_CALL_MS` when nobody says. */
  callMs?: number;
};

type SessionBot = { id: string; channel: { id: string; name: string | null } | null };

export class McpGateway {
  private readonly callMs: number;

  constructor(private readonly deps: McpDeps) {
    this.callMs = deps.callMs ?? TOOL_CALL_MS;
  }

  /**
   * What a session was granted goes when it ends. The event for it is the session's own: nobody
   * gave these grants, they came with it. Returns the way to stop.
   */
  start(): () => void {
    return this.deps.bus.subscribe("session.status", async ({ payload }) => {
      if (payload.status === "ended") await deleteSessionGrants(this.deps.db, payload.sessionId);
    });
  }

  /** The same for sessions nobody was there to see the end of. */
  async forgetEndedSessions(): Promise<void> {
    const gone = await deleteEndedSessionGrants(this.deps.db);
    if (gone > 0) this.deps.log.info({ grants: gone }, "grants of ended sessions removed");
  }

  /** The session a token was minted for, while it is still going. */
  async sessionOf(claims: ToolTokenClaims): Promise<CodingSession | null> {
    const session = await getSession(this.deps.db, claims.session);
    return session?.workspaceId === claims.ws && session.status !== "ended" ? session : null;
  }

  /**
   * The MCP servers to put in front of a session (spec §7.5 "downstream consumers via injected MCP
   * config"). One per connection whose provider publishes an MCP URL and whose grant names this
   * session, or the bot that opened it. The token is Perch's, not the provider's.
   */
  async serversFor(input: {
    workspaceId: string;
    /** Whom the session runs as: a person, or a bot, which has no personal connections. */
    userId: string;
    sessionId: string;
    /** The agent runs on this machine, where the public URL may be a port or a proxy it cannot use. */
    local?: boolean;
  }): Promise<SessionMcpServer[]> {
    const base = (input.local && this.deps.localUrl) || this.deps.publicUrl;
    const rows = await this.deps.connections.connections(input.workspaceId, input.userId);
    const names = await this.deps.connections.serverNames(input.workspaceId);
    const bot = await this.botOf(input.sessionId);
    const servers: SessionMcpServer[] = [];
    for (const row of rows) {
      const manifest = this.deps.connections.providers().find((m) => m.id === row.provider);
      if (!manifest || !mcpUrlOf(manifest, row.metadata.mcpUrl)) continue;
      if (!(await this.granted(row, input.sessionId, bot))) continue;
      servers.push({
        name: names.get(row.id) ?? row.provider,
        url: `${base.replace(/\/+$/, "")}/mcp/${row.id}`,
        token: await mintToolToken(this.deps.secret, {
          ws: input.workspaceId,
          user: input.userId,
          session: input.sessionId,
          exp: Date.now() + TOOL_TOKEN_MS,
        }),
      });
    }
    return servers;
  }

  /**
   * A new session is granted the connections its own owner may already use (task 1.17, ADR-0083):
   * a personal connection is the person acting through an agent, which is on-behalf-of by
   * definition. A workspace connection is not auto-granted — spec §3.5 wants those granted
   * explicitly — so it stays invisible to a session until the grants UI of task 2.14 says
   * otherwise. Nothing here narrows the tool list; a grant's `allowed_tools` does that, and the
   * gateway honours it the moment one is written.
   */
  async grantSession(input: {
    workspaceId: string;
    userId: string;
    sessionId: string;
  }): Promise<number> {
    const rows = await this.deps.connections.connections(input.workspaceId, input.userId);
    let granted = 0;
    for (const row of rows) {
      if (row.ownerType !== "user" || row.ownerId !== input.userId) continue;
      // One whose provider could not be reached a moment ago is as good as any (ADR-0222).
      if (row.status !== "active" && row.status !== "unreachable") continue;
      const manifest = this.deps.connections.providers().find((m) => m.id === row.provider);
      if (!manifest || !mcpUrlOf(manifest, row.metadata.mcpUrl)) continue;
      await upsertGrant(this.deps.db, {
        connectionId: row.id,
        subjectType: "session",
        subjectId: input.sessionId,
        allowedTools: null,
        requiresPermission: null,
        channels: null,
        obo: true,
        grantedBy: input.userId,
      });
      granted += 1;
    }
    return granted;
  }

  /**
   * What this session's grant holds it to: the tools it may see (null when the grant did not narrow
   * anything), and the ones a person has to say yes to each time. Nobody is there to ask on this
   * path, so the second list is refused outright, the way the Bot API's `tools.call` refuses it.
   */
  async grantFor(
    connection: Connection,
    sessionId: string,
  ): Promise<{ allowList: string[] | null; needsPerson: string[] }> {
    const granted = await this.granted(connection, sessionId, await this.botOf(sessionId));
    if (!granted) throw PerchError.forbidden("this session may not use that connection");
    return granted;
  }

  /** The bot a session was opened by, and the chat it answers in, when a bot opened it. */
  private async botOf(sessionId: string): Promise<SessionBot | null> {
    // An api token's caller has no session at all.
    const session = sessionId ? await getSession(this.deps.db, sessionId) : null;
    if (!session?.botId) return null;
    const channel = session.channelId ? await getChannel(this.deps.db, session.channelId) : null;
    return { id: session.botId, channel: channel && { id: channel.id, name: channel.name } };
  }

  /**
   * What this session may do with a connection: its own grant, else the one its bot was given
   * (ADR-0196). The bot's is read each time rather than copied, so revoking it takes effect on
   * sessions that are already open. A person's own connection lent to a bot is only good for that
   * person's turn, and a session in a thread is nobody's in particular.
   */
  private async granted(
    connection: Connection,
    sessionId: string,
    bot: SessionBot | null,
  ): Promise<{ allowList: string[] | null; needsPerson: string[] } | null> {
    // An api token's caller has no session at all.
    const own = sessionId
      ? await findGrant(this.deps.db, connection.id, "session", sessionId)
      : null;
    if (own) {
      return { allowList: own.allowedTools ?? null, needsPerson: own.requiresPermission ?? [] };
    }
    if (!bot) return null;
    const may = await this.deps.connections.mayUse({
      connection,
      subjectType: "bot",
      subjectId: bot.id,
      invokedBy: null,
      channel: bot.channel,
    });
    return may.ok
      ? { allowList: may.allowedTools, needsPerson: may.requiresPermission ?? [] }
      : null;
  }

  /** What the caller may see: the upstream's tools, filtered by the grant (spec §7.5). */
  async tools(connection: Connection, allowList: string[] | null): Promise<UpstreamTool[]> {
    let client: Client | undefined;
    try {
      client = await this.upstream(connection);
      const tools = allowed(await listUpstreamTools(client), allowList);
      await this.deps.connections.worked(connection);
      return tools;
    } catch (error) {
      await this.refused(connection, error);
      throw toolFailure(error, this.what(connection));
    } finally {
      this.close(client);
    }
  }

  /**
   * One tool call, audited whatever happens (spec §7.5 "every call audited"). A tool the grant does
   * not name is refused before the upstream is touched, and the refusal is audited too.
   */
  async call(input: {
    connection: Connection;
    allowList: string[] | null;
    /** Tools the grant keeps for a person's yes, where this caller has nobody to ask. */
    needsPerson?: string[];
    tool: string;
    args: Record<string, unknown>;
    /** Added to the server's URL for this call: how a provider is asked for its read-only mode. */
    params?: Record<string, string>;
    by: ActorContext;
    callerId: string;
  }): Promise<unknown> {
    const hash = await argsHash(input.args);
    const audit = (outcome: "ok" | "denied" | McpFailure) =>
      this.deps.bus.publish(
        "tools.called",
        {
          workspaceId: input.connection.workspaceId,
          connectionId: input.connection.id,
          tool: input.tool,
          // Who actually called it. A bot's tool call audited as a person's is a lie in the one
          // record that is supposed to settle arguments (task 3.3).
          callerType: input.by.actor.type,
          callerId: input.callerId,
          argsHash: hash,
          outcome,
        },
        { ...input.by, topics: [`ws:${input.connection.workspaceId}`] },
      );
    if (!permits(input.allowList, input.tool)) {
      await audit("denied");
      throw PerchError.forbidden(`this caller may not call ${input.tool}`, {
        rule: "connection.grant",
        tool: input.tool,
      });
    }
    if (input.needsPerson?.includes(input.tool)) {
      await audit("denied");
      throw PerchError.forbidden(`${input.tool} needs a person's permission each time`, {
        rule: "connection.permission",
        tool: input.tool,
      });
    }
    let client: Client | undefined;
    let result: unknown;
    try {
      client = await this.upstream(input.connection, input.params);
      result = await callUpstreamTool(client, {
        tool: input.tool,
        args: input.args,
        timeoutMs: this.callMs,
      });
    } catch (error) {
      await this.refused(input.connection, error);
      await audit(toolOutcome(error));
      throw toolFailure(error, { ...this.what(input.connection), tool: input.tool });
    } finally {
      this.close(client);
    }
    await this.deps.connections.worked(input.connection);
    await audit(answerOutcome(result));
    return result;
  }

  /**
   * A server that no longer takes the sign-in it gave has said what the connection is worth. Of a
   * pasted token it says less: the provider's REST API may go on taking one its MCP server does not.
   */
  private async refused(connection: Connection, error: unknown): Promise<void> {
    if (connection.kind !== "mcp_oauth" || mcpFailure(error).status !== 401) return;
    await this.deps.connections.failed(connection, error);
  }

  private what(connection: Connection): { server: string; limitMs: number } {
    const server = this.deps.connections.manifest(connection.provider).name;
    return { server, limitMs: this.callMs };
  }

  /** Not waited for: ending the session at the provider is a round trip the caller has no use for. */
  private close(client: Client | undefined): void {
    void client?.close().catch(() => undefined);
  }

  /** The upstream server, with the connection's own token on it and nothing of the caller's. */
  private async upstream(
    connection: Connection,
    params: Record<string, string> = {},
  ): Promise<Client> {
    const manifest = this.deps.connections.manifest(connection.provider);
    const server = mcpUrlOf(manifest, connection.metadata.mcpUrl);
    if (!server) throw PerchError.validation(`${manifest.name} publishes no MCP server`);
    const asked = new URL(server);
    for (const [name, value] of Object.entries(params)) asked.searchParams.set(name, value);
    const url = Object.keys(params).length > 0 ? asked.href : server;
    // The token, and whatever else this provider asks for on a request, from its manifest (task
    // 3.11): Notion refuses one without `Notion-Version`, and its MCP server is no different.
    const headers = mcpTokenHeaders(manifest, await this.deps.connections.tokenFor(connection));
    // The request for a call lasts as long as the call may, and a little more for the cancelling.
    const fetch = this.deps.connections.mcpFetch(connection, this.callMs + 60_000);
    return openUpstream({ url, headers, ...(fetch ? { fetch } : {}) });
  }
}
