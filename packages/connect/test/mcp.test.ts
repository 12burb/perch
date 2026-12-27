import { afterAll, describe, expect, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  allowed,
  argsHash,
  callUpstreamTool,
  listUpstreamTools,
  McpError,
  mcpTokenHeaders,
  openUpstream,
  parseManifest,
  permits,
  type UpstreamTool,
} from "../src/index.ts";

/**
 * Task 1.17 (spec §7.5): the parts of the gateway that decide what a caller may see and what the
 * audit log records. Both are pure, and both are the sort of thing that is quietly wrong for
 * months if nobody pins it down.
 */

const tools: UpstreamTool[] = [
  { name: "list_issues", description: "List issues" },
  { name: "create_issue" },
  { name: "delete_repo" },
];

describe("the grant's allow-list", () => {
  test("no list means every tool; a list means exactly those, in the upstream's order", () => {
    expect(allowed(tools, null).map((t) => t.name)).toEqual([
      "list_issues",
      "create_issue",
      "delete_repo",
    ]);
    expect(allowed(tools, ["create_issue", "list_issues"]).map((t) => t.name)).toEqual([
      "list_issues",
      "create_issue",
    ]);
  });

  test("a tool nobody may call is not advertised either", () => {
    // §7.5 filters the list, not just the call: a caller should not learn that delete_repo exists.
    const visible = allowed(tools, ["list_issues"]);
    expect(visible.map((t) => t.name)).toEqual(["list_issues"]);
    expect(permits(["list_issues"], "delete_repo")).toBe(false);
    expect(permits(["list_issues"], "list_issues")).toBe(true);
    // An empty list is a list: it permits nothing, which is not the same as permitting everything.
    expect(allowed(tools, [])).toEqual([]);
    expect(permits([], "list_issues")).toBe(false);
    expect(permits(null, "delete_repo")).toBe(true);
  });
});

describe("the audit fingerprint", () => {
  test("the same call fingerprints the same way whatever order its keys arrived in", async () => {
    const one = await argsHash({ repo: "perch", owner: "12burb", state: "open" });
    const two = await argsHash({ state: "open", owner: "12burb", repo: "perch" });
    expect(one).toBe(two);
    expect(one).toHaveLength(32);
  });

  test("nested keys are ordered too, and a different call is a different fingerprint", async () => {
    const one = await argsHash({ filter: { state: "open", label: "bug" } });
    const two = await argsHash({ filter: { label: "bug", state: "open" } });
    expect(one).toBe(two);
    expect(await argsHash({ filter: { state: "closed", label: "bug" } })).not.toBe(one);
    expect(await argsHash({})).not.toBe(await argsHash({ a: 1 }));
  });

  test("a fingerprint does not carry what was in the arguments", async () => {
    const hash = await argsHash({ token: "ghp_secret_value", body: "a private note" });
    expect(hash).not.toContain("ghp");
    expect(hash).not.toContain("private");
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
  });
});

/** A provider's MCP server that keeps a session per client, and writes down what it was asked. */
function provider() {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const requests: { method: string; session: string | null; headers: Headers; body: string }[] = [];
  let release = () => {};
  const pages: Record<string, { names: string[]; next?: string }> = {
    first: { names: ["list_issues"], next: "second" },
    second: { names: ["create_issue"], next: "third" },
    third: { names: ["delete_repo"] },
  };
  const connected = async () => {
    const server = new Server({ name: "stand-in", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      const page = pages[request.params?.cursor ?? "first"];
      return {
        tools: (page?.names ?? []).map((name) => ({
          name,
          inputSchema: { type: "object" as const },
        })),
        ...(page?.next ? { nextCursor: page.next } : {}),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (request.params.name === "broken") throw new Error("there is no such repository");
      if (request.params.name === "slow") {
        await new Promise<void>((resolve) => {
          release = resolve;
          extra.signal.addEventListener("abort", () => resolve());
        });
      }
      return { content: [{ type: "text" as const, text: "done" }] };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    await server.connect(transport);
    return transport;
  };
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const session = request.headers.get("mcp-session-id");
      const body = await request.clone().text();
      requests.push({ method: request.method, session, headers: request.headers, body });
      if (new URL(request.url).pathname === "/closed") {
        return new Response("bad key", { status: 401 });
      }
      const transport = session ? sessions.get(session) : await connected();
      if (!transport) return new Response("no such session", { status: 404 });
      return transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    requests,
    sessions,
    pages,
    release: () => release(),
    stop: () => http.stop(true),
  };
}

async function until(check: () => boolean): Promise<void> {
  const stop = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > stop) throw new Error("it never happened");
    await Bun.sleep(10);
  }
}

describe("a client on the provider's server", () => {
  const upstream = provider();
  afterAll(() => {
    void upstream.stop();
  });

  test("the tools of every page are listed", async () => {
    const client = await openUpstream({ url: upstream.url });
    try {
      const names = (await listUpstreamTools(client)).map((one) => one.name);
      expect(names).toEqual(["list_issues", "create_issue", "delete_repo"]);
    } finally {
      await client.close();
    }
  });

  test("a list that never ends is an error rather than a request for ever", async () => {
    upstream.pages.third = { names: ["delete_repo"], next: "second" };
    const client = await openUpstream({ url: upstream.url });
    try {
      await expect(listUpstreamTools(client)).rejects.toThrow(/does not end/);
    } finally {
      upstream.pages.third = { names: ["delete_repo"] };
      await client.close();
    }
  });

  test("the session it opened there is ended when it is closed", async () => {
    const before = upstream.sessions.size;
    const client = await openUpstream({ url: upstream.url });
    expect(upstream.sessions.size).toBe(before + 1);
    const opened = [...upstream.sessions.keys()].at(-1) ?? "";
    await callUpstreamTool(client, { tool: "list_issues", args: {}, timeoutMs: 5_000 });
    await client.close();
    const ends = upstream.requests.filter((one) => one.method === "DELETE");
    expect(ends.map((one) => one.session)).toContain(opened);
    expect(upstream.sessions.has(opened)).toBe(false);
  });

  test("a call that is given up on is cancelled there, and says that it may have been done", async () => {
    const client = await openUpstream({ url: upstream.url });
    const failed = await callUpstreamTool(client, { tool: "slow", args: {}, timeoutMs: 50 }).catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(McpError);
    expect((failed as McpError).failure).toBe("timed_out");
    await client.close();
    const asked = upstream.requests.find((one) => one.body.includes('"slow"'));
    const { id } = JSON.parse(asked?.body ?? "{}") as { id: number };
    const cancelled = upstream.requests.find((one) => one.body.includes("notifications/cancelled"));
    expect(JSON.parse(cancelled?.body ?? "{}")).toMatchObject({ params: { requestId: id } });
  });

  test("a call has the time it is given, and not the SDK's own minute", async () => {
    let asked: { timeout?: number } | undefined;
    const client = await openUpstream({ url: upstream.url });
    const call = client.callTool.bind(client);
    client.callTool = (params, schema, options) => {
      asked = options;
      return call(params, schema, options);
    };
    await callUpstreamTool(client, { tool: "list_issues", args: {}, timeoutMs: 600_000 });
    await client.close();
    expect(asked?.timeout).toBeGreaterThan(600_000);
  });

  test("a quiet request is not ended by Bun's own five minutes", async () => {
    const limits: unknown[] = [];
    const client = await openUpstream({
      url: upstream.url,
      fetch: (input, init) => {
        limits.push((init as { timeout?: unknown }).timeout);
        return fetch(input, init);
      },
    });
    await callUpstreamTool(client, { tool: "list_issues", args: {}, timeoutMs: 5_000 });
    await client.close();
    expect(new Set(limits)).toEqual(new Set([false]));
  });

  test("a no from the provider is told from a provider that is not there", async () => {
    const failure = async (work: () => Promise<unknown>) => {
      const error = await work().catch((one: unknown) => one);
      expect(error).toBeInstanceOf(McpError);
      return (error as McpError).failure;
    };
    const client = await openUpstream({ url: upstream.url });
    expect(
      await failure(() => callUpstreamTool(client, { tool: "broken", args: {}, timeoutMs: 5_000 })),
    ).toBe("refused");
    await client.close();
    const closed = upstream.url.replace("/mcp", "/closed");
    expect(await failure(() => openUpstream({ url: closed }))).toBe("refused");
    const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const url = `http://127.0.0.1:${gone.port}/mcp`;
    gone.stop(true);
    expect(await failure(() => openUpstream({ url }))).toBe("unreachable");
    // Going away in the middle of a call is not an answer either.
    const other = await openUpstream({ url: upstream.url });
    const waiting = failure(() =>
      callUpstreamTool(other, { tool: "slow", args: {}, timeoutMs: 5_000 }),
    );
    await until(() => upstream.requests.filter((one) => one.body.includes('"slow"')).length > 1);
    await other.close();
    expect(await waiting).toBe("unreachable");
  });

  test("a provider that hangs up without an answer is not waited for", async () => {
    // Answers in a stream, as many do, and says nothing or breaks off when the tool is called.
    let how: "ends" | "breaks" | "answers" = "ends";
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const { id, method } = (await request.json()) as { id?: number; method: string };
        if (id === undefined) return new Response(null, { status: 202 });
        const say = (result: unknown) =>
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`;
        const text = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            if (method === "initialize") {
              controller.enqueue(
                text.encode(
                  say({
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "stand-in", version: "1" },
                  }),
                ),
              );
            } else {
              controller.enqueue(text.encode(": working on it\n\n"));
              await Bun.sleep(50);
              if (how === "breaks") return controller.error(new Error("gone"));
              if (how === "answers") {
                controller.enqueue(text.encode(say({ content: [{ type: "text", text: "done" }] })));
              }
            }
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const client = await openUpstream({ url: `http://127.0.0.1:${http.port}/mcp` });
    const input = { tool: "deploy", args: {}, timeoutMs: 4_000 };
    try {
      for (how of ["ends", "breaks"] as const) {
        const failed = await callUpstreamTool(client, input).catch((error: unknown) => error);
        expect(failed, how).toMatchObject({ failure: "unreachable" });
        expect(String(failed)).toContain("may have been done all the same");
      }
      how = "answers";
      expect(await callUpstreamTool(client, input)).toMatchObject({
        content: [{ type: "text", text: "done" }],
      });
    } finally {
      await client.close();
      await http.stop(true);
    }
  }, 20_000);

  test("the key goes in the header the manifest names for the MCP server", async () => {
    const manifest = (extra: string) =>
      parseManifest(`
id: keyed
name: Keyed
auth: [token]
api_base: https://api.keyed.test
mcp_url: ${upstream.url}
token_header: x-api-key
token_scheme: raw
${extra}`);
    const sent = async (extra: string) => {
      const before = upstream.requests.length;
      const client = await openUpstream({
        url: upstream.url,
        headers: mcpTokenHeaders(manifest(extra), "k-1"),
      });
      await client.close();
      const [first] = upstream.requests.slice(before);
      return [first?.headers.get("x-api-key"), first?.headers.get("authorization")];
    };
    // MCP says where a server takes its token, whatever the provider's REST API does with it …
    expect(await sent("")).toEqual([null, "Bearer k-1"]);
    // … unless the manifest says that this one takes it elsewhere.
    expect(await sent("mcp_token_header: x-api-key\nmcp_token_scheme: raw")).toEqual(["k-1", null]);
  });
});
