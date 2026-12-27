import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { type Connection, schema } from "@perch/db";
import { createInProcessRunner } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { upsertGrant } from "../src/repos/connections.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { McpGateway, mintToolToken } from "../src/services/mcp.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.17 (spec §7.5): the MCP gateway. An ACP session is handed `/mcp/{connectionId}` and a
 * token Perch minted for it; the gateway attaches the connection's real credential upstream. The
 * acceptance is the one §11 names — the agent lists issues, and the provider's token never appears
 * in the runner — plus the two rules that make the proxy worth having: a grant's allow-list decides
 * what a session may call, and every call is audited whichever way it goes.
 *
 * The provider is a stand-in on this machine, reached through the connection's `api_base` and
 * `mcp_url` — the same fields a GitHub Enterprise install would use, so there is no test-only seam.
 * This environment cannot reach api.githubcopilot.com, so nothing here claims to have run against
 * GitHub's own MCP server (ADR-0083).
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let upstream: ReturnType<typeof Bun.serve> | null = null;
let upstreamUrl = "";
const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");

/** The provider's credential. It must reach the stand-in and nothing else. */
const PAT = "github_pat_11ABCDE0000gateway0000wxyz";

/** Every authorization header the stand-in was shown, so the test can prove what went out. */
const seen: { path: string; auth: string | null }[] = [];
/** What was in the requests it answered. */
const seenBodies: string[] = [];
/** The tools the stand-in was actually asked to run. */
const called: string[] = [];

/** The provider's MCP server: two tools on a page each, one of which the allow-list takes away. */
function upstreamServer(): Server {
  const server = new Server({ name: "stand-in", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async (request) =>
    request.params?.cursor === "2"
      ? {
          tools: [
            {
              name: "create_issue",
              description: "Open an issue",
              inputSchema: { type: "object" as const, properties: { title: { type: "string" } } },
            },
          ],
        }
      : {
          tools: [
            {
              name: "list_issues",
              description: "Issues on a repository",
              inputSchema: { type: "object" as const, properties: { repo: { type: "string" } } },
            },
          ],
          nextCursor: "2",
        },
  );
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    called.push(request.params.name);
    if (request.params.name === "delete_repo") {
      return { isError: true, content: [{ type: "text" as const, text: "you may not" }] };
    }
    if (request.params.name === "migrate") await Bun.sleep(60_000);
    const repo = String(request.params.arguments?.repo ?? "?");
    return { content: [{ type: "text" as const, text: `#1 flaky test in ${repo}` }] };
  });
  return server;
}

/** Whether the provider is there at all, and whether it still takes the key. */
let upstreamStatus = 200;

/** Who the next connection to Vercel says it speaks as. */
let accountName = "";

/** The gateway tokens the runner was handed, in the order sessions were opened there. */
const handed: string[] = [];

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      seen.push({ path: url.pathname, auth });
      // The paste lane checks a token against the provider before keeping it.
      if (url.pathname === "/user") {
        if (auth !== `Bearer ${PAT}`) return Response.json({ message: "no" }, { status: 401 });
        return Response.json({ login: "octocat" });
      }
      if (url.pathname === "/v2/user") return Response.json({ user: { username: accountName } });
      if (url.pathname !== "/mcp") return Response.json({ message: "no" }, { status: 404 });
      if (upstreamStatus !== 200) return new Response("not now", { status: upstreamStatus });
      seenBodies.push(await request.clone().text());
      // The credential the gateway attaches: anything else gets nothing.
      if (auth !== `Bearer ${PAT}`) {
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      const server = upstreamServer();
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  upstreamUrl = `http://127.0.0.1:${upstream.port}`;

  // The gateway's URL comes from PERCH_PUBLIC_URL, which is fixed at boot, so the port is chosen
  // before the app is booted and handed straight back to serve().
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = reserved.port;
  reserved.stop(true);

  booted = await bootTestApp(
    { PERCH_PUBLIC_URL: `http://127.0.0.1:${port}` },
    { sessions: { silenceMs: 60_000 } },
  );
  projectsDir = mkdtempSync(join(tmpdir(), "perch-mcp-"));
  const runner = createInProcessRunner({
    projectsDir,
    portsIntervalMs: 0,
    sessions: {
      agents: { fake: { name: "Fake Agent", command: process.execPath, args: [fixture] } },
      defaultAgent: "fake",
    },
  });
  booted.runners.attach({
    ...runner,
    call: (method, params, options) => {
      const { mcp_servers: servers = [] } = params as { mcp_servers?: { token?: string }[] };
      for (const server of servers) if (server.token) handed.push(server.token);
      return runner.call(method, params, options);
    },
  });
  running = serve(booted, { port, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  upstream?.stop(true);
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  return { cookie: cookiesFrom(res) };
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as unknown };
}

async function readyProject(cookie: string, ws: string, name: string): Promise<string> {
  const created = (await call(`/api/workspaces/${ws}/projects`, cookie, {
    method: "POST",
    json: { name },
  })) as { body: { id: string } };
  const id = created.body.id;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/projects/${id}`, cookie)) as {
      body: { status: string; status_message: string | null };
    };
    if (res.body.status === "ready") return id;
    if (res.body.status === "error" || Date.now() > deadline) {
      throw new Error(`project ${res.body.status}: ${res.body.status_message}`);
    }
    await Bun.sleep(50);
  }
}

type SessionBody = { id: string; status: string; status_message: string | null };

async function untilStatus(cookie: string, id: string, status: string): Promise<SessionBody> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = (await call(`/api/sessions/${id}`, cookie)) as { body: SessionBody };
    if (res.body.status === status) return res.body;
    if (Date.now() > deadline) {
      throw new Error(`session stayed ${res.body.status} (${res.body.status_message})`);
    }
    await Bun.sleep(25);
  }
}

type EventsBody = { events: { seq: number; event: { type: string; delta?: string } }[] };

async function transcript(cookie: string, id: string): Promise<string> {
  const replay = (await call(`/api/sessions/${id}/events`, cookie)) as { body: EventsBody };
  return replay.body.events
    .map((e) => (e.event.type === "text" ? (e.event.delta ?? "") : ""))
    .join("");
}

type AuditBody = { rows: { action: string; details: Record<string, unknown> }[] };

async function auditRows(cookie: string, ws: string): Promise<AuditBody["rows"]> {
  const res = (await call(`/api/workspaces/${ws}/audit?action=tools.called`, cookie)) as {
    body: AuditBody;
  };
  return res.body.rows;
}

/** The grants written for one subject, whatever they are on. */
function grantsOf(subjectId: string) {
  return booted.db.db
    .select({ id: schema.connectionGrants.id })
    .from(schema.connectionGrants)
    .where(eq(schema.connectionGrants.subjectId, subjectId));
}

/** The tool names in a `tools/list` answer. */
function toolNames(json: Record<string, unknown> | null): string[] {
  const result = json?.result as { tools?: { name: string }[] } | undefined;
  return (result?.tools ?? []).map((tool) => tool.name);
}

/** A JSON-RPC call straight at the gateway, the way a client that is not an agent would make it. */
async function rpc(
  url: string,
  token: string | null,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

describe("the MCP gateway (task 1.17)", () => {
  let ws = "";
  let cookie = "";
  let connectionId = "";
  /** The URL and token the session was given, lifted from what the agent reported. */
  let gatewayUrl = "";
  let gatewayToken = "";
  let sessionId = "";
  let userId = "";

  /** A session of somebody's, as a row: what its token stands on. */
  const sessionOf = async (user: string, workspaceId = ws): Promise<string> => {
    const [project] = await booted.db.db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.workspaceId, workspaceId))
      .limit(1);
    const [row] = await booted.db.db
      .insert(schema.codingSessions)
      .values({
        workspaceId,
        projectId: project?.id ?? "",
        userId: user,
        engine: "acp",
        modelProvider: "fake",
        modelId: "default",
      })
      .returning();
    return row?.id ?? "";
  };

  /** A gateway token as Perch mints one for a session. */
  const sessionToken = async (user = userId, session = sessionId) => ({
    token: await mintToolToken(booted.env.sessionSecret, {
      ws,
      user,
      session,
      exp: Date.now() + 60_000,
    }),
  });

  test("an agent lists issues through the gateway, and the token stays behind", async () => {
    const owner = await signUp("Mo", "mo-mcp@perch.test");
    cookie = owner.cookie;
    userId = ((await call("/api/me", cookie)) as { body: { id: string } }).body.id;
    const created = (await call("/api/workspaces", cookie, {
      method: "POST",
      json: { name: "Gateway Nest" },
    })) as { body: { id: string } };
    ws = created.body.id;

    const connected = (await call(`/api/workspaces/${ws}/connections`, cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        token: PAT,
        api_base: upstreamUrl,
        mcp_url: `${upstreamUrl}/mcp`,
      },
    })) as { status: number; body: { id: string; account: string | null } };
    expect(connected.status).toBe(201);
    expect(connected.body.account).toBe("octocat");
    connectionId = connected.body.id;

    const project = await readyProject(cookie, ws, "Gateway");
    const opened = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, cookie, {
      method: "POST",
      json: { engine: "acp", model: { provider: "fake", model_id: "default" }, prompt: "tools?" },
    })) as { status: number; body: SessionBody };
    expect(opened.status).toBe(201);
    sessionId = opened.body.id;
    await untilStatus(cookie, sessionId, "idle");

    const said = await transcript(cookie, sessionId);
    // The acceptance: the agent saw the provider's tools and got its issues back.
    expect(said).toContain("mcp github tools: list_issues, create_issue");
    expect(said).toContain("mcp github issues: #1 flaky test in o/r");
    expect(called).toContain("list_issues");

    // The invariant: what the runner held was Perch's token, not the provider's (AGENTS.md §1.6).
    // The agent printed it, and everybody in the workspace can read what an agent printed, so the
    // transcript has its name and not the bearer itself (ADR-0196).
    expect(handed).toHaveLength(1);
    const bearer = handed[0] ?? "";
    expect(bearer).not.toBe(PAT);
    expect(said).toContain("mcp github bearer: Bearer [redacted: PERCH_GATEWAY_TOKEN]");
    expect(said).not.toContain(bearer);
    expect(said).not.toContain(PAT);
    expect(said).not.toContain("github_pat_");
    gatewayToken = bearer;
    gatewayUrl = `${base}/mcp/${connectionId}`;

    // And the provider only ever saw its own credential, from the api's side of the proxy.
    const upstreamCalls = seen.filter((s) => s.path === "/mcp");
    expect(upstreamCalls.length).toBeGreaterThan(0);
    for (const request of upstreamCalls) expect(request.auth).toBe(`Bearer ${PAT}`);

    // Every call audited (spec §7.5): the tool, the caller, a hash of the arguments, the outcome.
    const rows = await auditRows(cookie, ws);
    const ok = rows.find((row) => row.details.tool === "list_issues");
    expect(ok?.details).toMatchObject({ connectionId, outcome: "ok", callerType: "user" });
    expect(String(ok?.details.argsHash)).toMatch(/^[0-9a-f]{16,}$/);
    // The hash is of the arguments, never the arguments: a repository name is the least of what a
    // tool call can carry.
    expect(JSON.stringify(rows)).not.toContain(PAT);
  }, 90_000);

  test("an agent on this machine is sent to Perch's own port, and one elsewhere to the public URL", async () => {
    // The public URL can be another port (docker -p) or a proxy that asks who is there: neither is
    // any use to an agent running beside the api.
    const gateway = new McpGateway({
      db: booted.db.db,
      bus: booted.bus,
      log: booted.log,
      connections: booted.connections,
      secret: booted.env.sessionSecret,
      publicUrl: "https://perch.example.com",
      localUrl: "http://127.0.0.1:7372",
    });
    const urls = async (local: boolean) =>
      (await gateway.serversFor({ workspaceId: ws, userId, sessionId, local })).map((server) =>
        "url" in server ? server.url : "",
      );
    expect(await urls(true)).toEqual([`http://127.0.0.1:7372/mcp/${connectionId}`]);
    expect(await urls(false)).toEqual([`https://perch.example.com/mcp/${connectionId}`]);
  });

  test("a grant's allow-list decides what the session may call, and a refusal is audited", async () => {
    // Both tools, while the grant names none.
    const listed = await rpc(gatewayUrl, gatewayToken, { method: "tools/list", params: {} });
    expect(listed.status).toBe(200);
    const tools = toolNames(listed.json);
    expect(tools).toEqual(["list_issues", "create_issue"]);

    await upsertGrant(booted.db.db, {
      connectionId,
      subjectType: "session",
      subjectId: sessionId,
      allowedTools: ["create_issue"],
      requiresPermission: null,
      channels: null,
      obo: true,
      grantedBy: userId,
    });

    const narrowed = await rpc(gatewayUrl, gatewayToken, { method: "tools/list", params: {} });
    const after = toolNames(narrowed.json);
    expect(after).toEqual(["create_issue"]);

    const before = called.length;
    const refused = await rpc(gatewayUrl, gatewayToken, {
      method: "tools/call",
      params: { name: "list_issues", arguments: { repo: "o/r" } },
    });
    // An MCP tool error is a result with isError, not a transport failure.
    const result = refused.json?.result as { isError?: boolean; content?: { text?: string }[] };
    const error = refused.json?.error as { message?: string } | undefined;
    expect(result?.isError === true || typeof error?.message === "string").toBe(true);
    expect(`${result?.content?.[0]?.text ?? ""}${error?.message ?? ""}`).toMatch(/list_issues/);
    // Refused before the upstream was touched: the provider never heard of this call.
    expect(called.length).toBe(before);

    const rows = await auditRows(cookie, ws);
    const denied = rows.find((row) => row.details.outcome === "denied");
    expect(denied?.details).toMatchObject({ tool: "list_issues", connectionId });
  }, 30_000);

  test("a tool the grant keeps for a person's yes is not one a session may just call", async () => {
    const { token } = await sessionToken();
    await upsertGrant(booted.db.db, {
      connectionId,
      subjectType: "session",
      subjectId: sessionId,
      allowedTools: null,
      requiresPermission: ["create_issue"],
      channels: null,
      obo: true,
      grantedBy: userId,
    });
    const listed = await rpc(gatewayUrl, token, { method: "tools/list", params: {} });
    expect(toolNames(listed.json)).toEqual(["list_issues"]);
    const before = called.length;
    const refused = await rpc(gatewayUrl, token, {
      method: "tools/call",
      params: { name: "create_issue", arguments: { title: "nobody said yes" } },
    });
    expect(JSON.stringify(refused.json)).toContain("person's permission");
    expect(called.length).toBe(before);
    const rows = await auditRows(cookie, ws);
    expect(
      rows.some((row) => row.details.tool === "create_issue" && row.details.outcome === "denied"),
    ).toBe(true);
  }, 30_000);

  test("a session's token stops working when its person leaves the workspace", async () => {
    // A workspace connection, which outlives anybody's membership, granted to Pat's session.
    const pat = await signUp("Pat", "pat-mcp@perch.test");
    const patId = ((await call("/api/me", pat.cookie)) as { body: { id: string } }).body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, cookie, {
      method: "POST",
      json: { email: "pat-mcp@perch.test", role: "member" },
    })) as { body: { accept_url: string } };
    const code = invite.body.accept_url.split("/invite/")[1] ?? "";
    await call(`/api/invites/${code}/accept`, pat.cookie, { method: "POST" });
    const shared = (await call(`/api/workspaces/${ws}/connections`, cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        owner_type: "workspace",
        token: PAT,
        api_base: upstreamUrl,
        mcp_url: `${upstreamUrl}/mcp`,
      },
    })) as { status: number; body: { id: string } };
    expect(shared.status).toBe(201);
    const patSession = await sessionOf(patId);
    await upsertGrant(booted.db.db, {
      connectionId: shared.body.id,
      subjectType: "session",
      subjectId: patSession,
      allowedTools: null,
      requiresPermission: null,
      channels: null,
      obo: false,
      grantedBy: userId,
    });
    const { token } = await sessionToken(patId, patSession);
    const url = `${base}/mcp/${shared.body.id}`;
    const list = { method: "tools/list", params: {} };
    expect((await rpc(url, token, list)).status).toBe(200);

    const removed = await call(`/api/workspaces/${ws}/members/${patId}`, cookie, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    expect((await rpc(url, token, list)).status).toBe(401);
  }, 30_000);

  test("an open session is told of a connection put in another's place, and gets a new bearer in time", async () => {
    const owner = await signUp("Ida", "ida-mcp@perch.test");
    const me = ((await call("/api/me", owner.cookie)) as { body: { id: string } }).body.id;
    const nest = (
      (await call("/api/workspaces", owner.cookie, {
        method: "POST",
        json: { name: "Swapping Nest" },
      })) as { body: { id: string } }
    ).body.id;
    const connect = async () =>
      (
        (await call(`/api/workspaces/${nest}/connections`, owner.cookie, {
          method: "POST",
          json: {
            kind: "token",
            provider: "github",
            token: PAT,
            api_base: upstreamUrl,
            mcp_url: `${upstreamUrl}/mcp`,
          },
        })) as { body: { id: string } }
      ).body.id;
    const first = await connect();
    const project = await readyProject(owner.cookie, nest, "Swapping");
    const { id } = (
      (await call(`/api/workspaces/${nest}/projects/${project}/sessions`, owner.cookie, {
        method: "POST",
        json: { engine: "acp", model: { provider: "fake", model_id: "default" }, prompt: "hello" },
      })) as { body: SessionBody }
    ).body;
    await untilStatus(owner.cookie, id, "idle");
    /** One more turn: the bearers the runner was handed with it. */
    const told = async (): Promise<string[]> => {
      const before = handed.length;
      const sent = await call(`/api/sessions/${id}/turns`, owner.cookie, {
        method: "POST",
        json: { text: "tools?" },
      });
      expect(sent.status).toBeLessThan(300);
      await untilStatus(owner.cookie, id, "idle");
      return handed.slice(before);
    };
    const issues = async () =>
      (await transcript(owner.cookie, id)).split("mcp github issues: #1 flaky test").length - 1;
    expect(await told()).toEqual([]);
    expect(await issues()).toBe(1);

    await call(`/api/workspaces/${nest}/connections/${first}`, owner.cookie, { method: "DELETE" });
    await upsertGrant(booted.db.db, {
      connectionId: await connect(),
      subjectType: "session",
      subjectId: id,
      allowedTools: null,
      requiresPermission: null,
      channels: null,
      obo: true,
      grantedBy: me,
    });
    expect(await told()).toHaveLength(1);
    expect(await issues()).toBe(2);
    expect(await told()).toEqual([]);

    try {
      // A bearer lasts twelve hours, and a session that is worked in may last longer.
      setSystemTime(new Date(Date.now() + 7 * 60 * 60_000));
      expect(await told()).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  }, 60_000);

  test("what became of a call is in the audit log, and the caller is told which it was", async () => {
    const { token } = await sessionToken();
    await upsertGrant(booted.db.db, {
      connectionId,
      subjectType: "session",
      subjectId: sessionId,
      allowedTools: null,
      requiresPermission: null,
      channels: null,
      obo: true,
      grantedBy: userId,
    });
    const tool = async (name: string) =>
      JSON.stringify(
        (await rpc(gatewayUrl, token, { method: "tools/call", params: { name, arguments: {} } }))
          .json,
      );
    const outcomes = async (name: string) =>
      (await auditRows(cookie, ws))
        .filter((row) => row.details.tool === name)
        .map((row) => row.details.outcome);

    // The provider's own no is an answer: it reaches the caller as it came.
    expect(await tool("delete_repo")).toContain("you may not");
    expect(await outcomes("delete_repo")).toEqual(["refused"]);

    try {
      upstreamStatus = 502;
      expect(await tool("while_down")).toContain("GitHub could not be reached");
      upstreamStatus = 401;
      expect(await tool("key_rotated")).toContain("connected again in Settings, Connections");
      // A list says so too.
      const listed = await rpc(gatewayUrl, token, { method: "tools/list", params: {} });
      expect(JSON.stringify(listed.json)).toContain("GitHub does not accept");
    } finally {
      upstreamStatus = 200;
    }
    expect(await outcomes("while_down")).toEqual(["unreachable"]);
    expect(await outcomes("key_rotated")).toEqual(["refused"]);
  }, 30_000);

  test("a call that takes longer than it may is cancelled at the provider, and said to be", async () => {
    const impatient = new McpGateway({
      db: booted.db.db,
      bus: booted.bus,
      log: booted.log,
      connections: booted.connections,
      secret: booted.env.sessionSecret,
      publicUrl: base,
      callMs: 200,
    });
    const connection = await booted.connections.connectionFor(ws, userId, connectionId);
    if (!connection) throw new Error("the connection is gone");
    const failed = await impatient
      .call({
        connection,
        allowList: null,
        tool: "migrate",
        args: {},
        by: { actor: { type: "user", id: userId }, meta: {} },
        callerId: userId,
      })
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "upstream_failed", status: 504 });
    expect(String(failed)).toContain("may have been done all the same");
    const rows = await auditRows(cookie, ws);
    expect(rows.find((row) => row.details.tool === "migrate")?.details.outcome).toBe("timed_out");
    const stop = Date.now() + 5_000;
    while (!seenBodies.some((body) => body.includes("notifications/cancelled"))) {
      if (Date.now() > stop) throw new Error("the provider was never told");
      await Bun.sleep(20);
    }
  }, 60_000);

  test("a client that listens is told of a change, asks for nothing meanwhile, and stops with the session", async () => {
    const mine = await sessionOf(userId);
    const grant = {
      connectionId,
      subjectType: "session" as const,
      subjectId: mine,
      allowedTools: ["list_issues"],
      requiresPermission: null,
      channels: null,
      obo: true,
      grantedBy: userId,
    };
    await upsertGrant(booted.db.db, grant);
    const { token } = await sessionToken(userId, mine);
    const gets: number[] = [];
    let changes = 0;
    const client = new Client({ name: "an-agent", version: "1" }, { capabilities: {} });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changes += 1;
    });
    const listening = booted.mcpListeners.size;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gatewayUrl), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (input, init) => {
          const res = await fetch(input, init);
          if (init?.method === "GET") gets.push(res.status);
          return res;
        },
      }),
    );
    try {
      // A client whose stream is ended opens another a second later, and Bun ends one that has been
      // quiet for ten.
      await Bun.sleep(13_000);
      expect(gets).toEqual([200]);
      expect(booted.mcpListeners.size).toBe(listening + 1);
      expect((await client.listTools()).tools.map((one) => one.name)).toEqual(["list_issues"]);

      await booted.connections.grant({
        connection: (await booted.connections.connectionFor(
          ws,
          userId,
          connectionId,
        )) as Connection,
        subjectType: "session",
        subjectId: mine,
        allowedTools: ["create_issue"],
        grantedBy: userId,
        shared: false,
        by: { actor: { type: "user", id: userId }, meta: {} },
      });
      const stop = Date.now() + 5_000;
      while (changes === 0) {
        if (Date.now() > stop) throw new Error("the client was never told");
        await Bun.sleep(20);
      }
      expect((await client.listTools()).tools.map((one) => one.name)).toEqual(["create_issue"]);
      expect(gets).toEqual([200]);

      const row = await booted.sessions.get(mine);
      if (!row) throw new Error("the session is gone");
      await booted.sessions.finish(row);
      expect(booted.mcpListeners.size).toBe(listening);
      // Its token is over, and so is what it was granted.
      const list = { method: "tools/list", params: {} };
      expect((await rpc(gatewayUrl, token, list)).status).toBe(401);
      expect(await grantsOf(mine)).toEqual([]);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("grants of sessions that are over, or gone, are cleared at start, and of no others", async () => {
    const open = await sessionOf(userId);
    const ended = await sessionOf(userId);
    await booted.db.db
      .update(schema.codingSessions)
      .set({ status: "ended" })
      .where(eq(schema.codingSessions.id, ended));
    const missing = crypto.randomUUID();
    const bot = crypto.randomUUID();
    for (const [subjectType, subjectId] of [
      ["session", open],
      ["session", ended],
      ["session", missing],
      ["bot", bot],
    ] as const) {
      await upsertGrant(booted.db.db, {
        connectionId,
        subjectType,
        subjectId,
        allowedTools: null,
        requiresPermission: null,
        channels: null,
        obo: true,
        grantedBy: userId,
      });
    }
    await booted.mcp.forgetEndedSessions();
    expect(await grantsOf(ended)).toEqual([]);
    expect(await grantsOf(missing)).toEqual([]);
    expect(await grantsOf(open)).toHaveLength(1);
    expect(await grantsOf(bot)).toHaveLength(1);
    // A token for a session nobody knows is worth nothing either.
    const { token } = await sessionToken(userId, missing);
    expect((await rpc(gatewayUrl, token, { method: "tools/list", params: {} })).status).toBe(401);
  }, 30_000);

  test("two connections to one provider have a name each, which they keep", async () => {
    const mine = await sessionOf(userId);
    const connect = async (account: string) => {
      accountName = account;
      const made = (await call(`/api/workspaces/${ws}/connections`, cookie, {
        method: "POST",
        json: {
          kind: "token",
          provider: "vercel",
          token: PAT,
          api_base: upstreamUrl,
          mcp_url: `${upstreamUrl}/mcp`,
        },
      })) as { status: number; body: { id: string } };
      expect(made.status).toBe(201);
      return made.body.id;
    };
    const named = async () => {
      await booted.mcp.grantSession({ workspaceId: ws, userId, sessionId: mine });
      const servers = await booted.mcp.serversFor({ workspaceId: ws, userId, sessionId: mine });
      return new Map(
        servers.map((one) => ["url" in one ? (one.url.split("/").at(-1) ?? "") : "", one.name]),
      );
    };
    const work = await connect("Acme Robin");
    expect((await named()).get(work)).toBe("vercel");
    const home = await connect("robin@home");
    const again = await connect("robin@home");
    const names = await named();
    expect(names.get(work)).toBe("vercel");
    expect(names.get(home)).toBe("vercel-robin-home");
    expect(names.get(again)).toBe("vercel-robin-home-2");
    // The first one goes: its name does not come to mean another account.
    await call(`/api/workspaces/${ws}/connections/${work}`, cookie, { method: "DELETE" });
    expect((await named()).get(home)).toBe("vercel-robin-home");
  }, 30_000);

  test("no token, no gateway", async () => {
    const res = await fetch(gatewayUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="perch"');

    // A token for a different session is a token for a different session.
    const other = await rpc(gatewayUrl, `${gatewayToken}tampered`, {
      method: "tools/list",
      params: {},
    });
    expect(other.status).toBe(401);
  }, 30_000);
});
