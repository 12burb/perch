/**
 * A stand-in for Perch's MCP gateway: one tool over Streamable HTTP, answered without a session, and
 * a record of what each request was signed with, and what each call of the tool was.
 */
export function startMcpServer() {
  const bearers: (string | null)[] = [];
  const calls: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bearers.push(request.headers.get("authorization"));
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const answer = (result: Record<string, unknown>) =>
        Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          return answer({
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stand-in", version: "1" },
          });
        case "tools/list":
          return answer({
            tools: [{ name: "list_issues", inputSchema: { type: "object", properties: {} } }],
          });
        case "tools/call":
          calls.push(request.headers.get("authorization"));
          return answer({ content: [{ type: "text", text: "#1 It hangs" }] });
        default:
          return answer({});
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    bearers,
    calls,
    close: () => server.stop(true),
  };
}
