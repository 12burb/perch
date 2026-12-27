/**
 * The MCP gateway over HTTP (spec §7.5 `/mcp/{connectionId}`; task 1.17).
 *
 * Perch is a Streamable HTTP MCP server here, and an MCP client upstream. A caller reaches it with
 * a token of Perch's own — a session's, an api token, or a browser session — and never with a
 * provider's credential; the provider's credential is attached on the upstream call inside
 * `McpGateway` and goes nowhere else (AGENTS.md §1.6).
 *
 * `/mcp/perch` is the other half (spec §7.5 "Perch's own MCP server"; task 3.12): there Perch is
 * the provider rather than the proxy, and the caller is an agent outside holding an api token.
 *
 * These routes are outside the OpenAPI document on purpose: their contract is MCP's, not Perch's,
 * and describing JSON-RPC-over-POST as REST would describe it wrongly.
 */

import { type OpenAPIHono, z } from "@hono/zod-openapi";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Connection, McpServer } from "@perch/db";
import type { Server as BunServer } from "bun";
import type { Context } from "hono";
import { getBunServer } from "hono/bun";
import type { ActorContext } from "../auth/authorize.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { getBot } from "../repos/bots.ts";
import { getMcpServer } from "../repos/mcp-servers.ts";
import { findMembership } from "../repos/workspaces.ts";
import { verifyToolToken } from "../services/mcp.ts";
import { allowed, type PerchCaller } from "../services/perch-mcp.ts";
import { resolveApiToken } from "../services/tokens.ts";

/** Who is calling, once their token has been read. */
type Caller = {
  workspaceId: string;
  /** A person, or the bot a session runs as (ADR-0196). */
  type: "user" | "bot";
  userId: string;
  sessionId: string;
  /** Whether it may run a tool: a session's token may, an api token needs the scope for it. */
  runsTools: boolean;
};

/** A session's caller: also the person whose membership its token stands on, and until when. */
type SessionCaller = Caller & { personId: string; until: number };

/** The challenge an MCP client needs in order to know it should go and get a token. */
function unauthorized(c: Context<AppEnv>, message: string) {
  return c.json({ error: { code: "unauthorized", message } }, 401, {
    "www-authenticate": 'Bearer realm="perch"',
  });
}

/**
 * A tool may take minutes and a client that listens may hear nothing for hours, and Bun closes a line
 * that has been quiet for ten seconds. How long a call may take is the gateway's limit (ADR-0219).
 */
function noHurry(c: Context<AppEnv>): void {
  getBunServer<BunServer<unknown> | undefined>(c)?.timeout?.(c.req.raw, 0);
}

/**
 * What a server that keeps no session answers to anything but a request: there is no stream to
 * listen on and none to end. A client takes it as that, and does not ask again.
 */
function postOnly(c: Context<AppEnv>) {
  return c.json({ error: { code: "method_not_allowed", message: "POST only" } }, 405, {
    allow: "POST",
  });
}

/** One request, answered by a server made for it: nothing is kept between two. */
async function answer(c: Context<AppEnv>, server: Server): Promise<Response> {
  noHurry(c);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(c.req.raw);
  } finally {
    await server.close().catch(() => undefined);
  }
}

export function registerMcp(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  // Perch's own server. It is registered before `/mcp/:connectionId` because `perch` is not a
  // connection id and never will be — an id is a uuid.
  app.all("/mcp/perch", async (c) => {
    const caller = await apiTokenCaller(c.req.header("authorization"), deps);
    if (!caller) return unauthorized(c, "an api token is required");
    // What it may do is on the token, so there is no change to listen for.
    if (c.req.method !== "POST") return postOnly(c);
    const by: ActorContext = {
      actor: { type: "user", id: caller.userId },
      meta: { requestId: c.get("requestId") },
    };
    return answer(c, perchServerFor(deps, caller, by));
  });

  app.all("/mcp/:connectionId", async (c) => {
    const connectionId = c.req.param("connectionId");
    const header = c.req.header("authorization");
    // A gateway token is a session's; an api token is a person's. The first is how an agent Perch
    // started reaches a connection; the second is how anything else reaches a server that has no
    // credential to hand out (task 3.24).
    const session = await sessionCaller(header, deps);
    const outside = session ? null : await apiTokenCaller(header, deps);
    // MCP clients expect the challenge, so they know to go and get a token.
    if (!session && !outside) return unauthorized(c, "a gateway token is required");
    // Neither a connection nor a server has an id of any other shape, so anything else is not
    // found rather than a question for the database (which would refuse the value with a 500).
    if (!z.uuid().safeParse(connectionId).success) throw PerchError.notFound("connection");
    // A runner-local server is reached at the same shape and answers the same protocol; which of
    // the two an id names is Perch's business, not the caller's (spec §3.5; task 3.24).
    const local = await getMcpServer(deps.db.db, connectionId);
    const caller = session ?? (outside && (await outsideCaller(outside, local, deps)));
    if (!caller) throw PerchError.notFound("connection");
    const by: ActorContext = {
      actor: { type: caller.type, id: caller.userId },
      meta: { requestId: c.get("requestId") },
    };
    if (local && local.workspaceId === caller.workspaceId) {
      if (c.req.method !== "POST") return postOnly(c);
      return answer(c, localServerFor(deps, local, caller, by));
    }
    const connection = await deps.connections.connectionFor(
      caller.workspaceId,
      caller.userId,
      connectionId,
    );
    if (!connection) throw PerchError.notFound("connection");
    const grant = await deps.mcp.grantFor(connection, caller.sessionId);
    if (session && c.req.method === "GET") {
      noHurry(c);
      const { workspaceId, sessionId, personId, until } = session;
      const stream = deps.mcpListeners.stream({
        workspaceId,
        connectionId,
        sessionId,
        personId,
        until,
        signal: c.req.raw.signal,
      });
      // Asked again now that an end would be heard: it may have come between the two (ADR-0199).
      if (await sessionCaller(header, deps)) return stream;
      await stream.body?.cancel();
      return unauthorized(c, "a gateway token is required");
    }
    if (c.req.method !== "POST") return postOnly(c);
    return answer(c, mcpServerFor(deps, connection, grant, caller, by));
  });
}

/**
 * A server the runner hosts, as an MCP server of Perch's (task 3.24). There is no allow-list here
 * because there is no grant: a local server carries no credential of anybody's, so what gates it
 * is the workspace it belongs to, the runner's policy on its command (ADR-0142), and — for an api
 * token — the same `tools:call` scope Perch's own `connections.call` asks for.
 */
function localServerFor(deps: Deps, row: McpServer, caller: Caller, by: ActorContext): Server {
  const server = new Server(
    { name: `perch-${row.name}`, version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await deps.localMcp.tools(row, null, caller.userId);
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: (tool.inputSchema ?? { type: "object" }) as { type: "object" },
      })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (!caller.runsTools) {
      throw PerchError.forbidden(`${request.params.name} needs the tools:call scope`, {
        rule: "token.scope",
        scope: "tools:call",
      });
    }
    const result = await deps.localMcp.call({
      server: row,
      allowList: null,
      tool: request.params.name,
      args: request.params.arguments ?? {},
      by,
      callerId: caller.userId,
      userId: caller.userId,
    });
    return result as { content: { type: "text"; text: string }[] };
  });
  return server;
}

function mcpServerFor(
  deps: Deps,
  connection: Connection,
  grant: { allowList: string[] | null; needsPerson: string[] },
  caller: Caller,
  by: ActorContext,
): Server {
  const server = new Server(
    { name: `perch-${connection.provider}`, version: "1" },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await deps.mcp.tools(connection, grant.allowList);
    return {
      tools: tools
        .filter((tool) => !grant.needsPerson.includes(tool.name))
        .map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          // The upstream's own schema, passed through: Perch does not get to reinterpret it.
          inputSchema: (tool.inputSchema ?? { type: "object" }) as { type: "object" },
        })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await deps.mcp.call({
      connection,
      ...grant,
      tool: request.params.name,
      args: request.params.arguments ?? {},
      by,
      callerId: caller.userId,
    });
    return result as { content: { type: "text"; text: string }[] };
  });
  return server;
}

/**
 * Perch's own tools, filtered to what this token may do. A tool the caller has no scope for is
 * never listed, so an agent plans with the doors it actually has (spec §7.5).
 */
function perchServerFor(deps: Deps, caller: PerchCaller, by: ActorContext): Server {
  const server = new Server({ name: "perch", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: deps.perchMcp.tools(caller).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await deps.perchMcp.call(
        caller,
        request.params.name,
        request.params.arguments ?? {},
        by,
      );
    } catch (error) {
      // MCP's own convention: a tool that would not run says so in its result, so the agent can
      // read the reason and try something else. A JSON-RPC error would only tell it the call
      // broke. Perch's errors are already written for a person (spec §7.8), so they say enough.
      const message = error instanceof PerchError ? error.message : "that did not work";
      if (!(error instanceof PerchError)) {
        deps.log.error({ err: error, tool: request.params.name }, "a perch mcp tool failed");
      }
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  });
  return server;
}

/** The api token a caller arrived with (spec §7.1: "Bearer api token (SDKs, MCP server)"). */
async function apiTokenCaller(header: string | undefined, deps: Deps): Promise<PerchCaller | null> {
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token.startsWith("pat_")) return null;
  const resolved = await resolveApiToken(deps.db.db, token);
  // The workspace on a token was the caller's choice when they made it (routes/me.ts checks it
  // then); membership is checked again here because this is where the token stands in for the
  // path, and somebody who has left a workspace keeps their token.
  if (
    resolved?.workspaceId &&
    !(await findMembership(deps.db.db, resolved.workspaceId, resolved.userId))
  ) {
    return null;
  }
  if (!resolved) return null;
  return { userId: resolved.userId, workspaceId: resolved.workspaceId, scopes: resolved.scopes };
}

/**
 * An api token at a server a runner hosts. One made for a workspace acts there; one made for none
 * acts wherever its owner is a member, which is where the server is, or it is not there for them.
 */
async function outsideCaller(
  outside: PerchCaller,
  local: McpServer | null,
  deps: Deps,
): Promise<Caller | null> {
  let { workspaceId } = outside;
  if (!workspaceId) {
    if (!local || !(await findMembership(deps.db.db, local.workspaceId, outside.userId))) {
      return null;
    }
    workspaceId = local.workspaceId;
  }
  return {
    workspaceId,
    type: "user",
    userId: outside.userId,
    sessionId: "",
    runsTools: allowed(outside, "tools:call"),
  };
}

/** The bearer token a session arrived with, if Perch minted it and it is still good. */
async function sessionCaller(
  header: string | undefined,
  deps: Deps,
): Promise<SessionCaller | null> {
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  const claims = await verifyToolToken(deps.env.sessionSecret, token);
  if (!claims) return null;
  // It has twelve hours at the most, and is over before that when its session is.
  if (!(await deps.mcp.sessionOf(claims))) return null;
  // It speaks for a person; somebody removed from the workspace is refused here for the same reason
  // their api token is. A session that runs as a bot speaks for the bot, for as long as the bot is
  // switched on and its owner is still here.
  const bot = await getBot(deps.db.db, claims.user);
  const person = bot?.ownerId ?? claims.user;
  if (bot && (bot.workspaceId !== claims.ws || bot.status !== "active")) return null;
  if (!(await findMembership(deps.db.db, claims.ws, person))) return null;
  return {
    workspaceId: claims.ws,
    type: bot ? "bot" : "user",
    userId: claims.user,
    sessionId: claims.session,
    runsTools: true,
    personId: person,
    until: claims.exp,
  };
}
