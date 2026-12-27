/**
 * The MCP gateway (spec §3.5, §7.5; task 1.17): Perch stands between an agent and a provider's MCP
 * server so the agent never holds the credential.
 *
 * The shape is a proxy that understands what it is proxying. It has to: §7.5 says tools are
 * filtered by a grant's allow-list and every call is audited, and neither is possible without
 * reading the traffic. So the gateway speaks MCP on both sides — a client upstream, carrying the
 * connection's delegated token, and a server downstream, carrying nothing at all.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError as ProtocolError } from "@modelcontextprotocol/sdk/types.js";

export type UpstreamTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

/**
 * Why there is no result. `refused` is the provider's answer: an error of the protocol's, or an HTTP
 * status that says no. `unreachable` is no answer of any use. `timed_out` is Perch that stopped
 * waiting, and says nothing about whether the provider did the thing.
 */
export type McpFailure = "refused" | "unreachable" | "timed_out";

export class McpError extends Error {
  constructor(
    message: string,
    readonly failure: McpFailure = "unreachable",
    /** The HTTP status the provider said no with, when that is how it said it. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "McpError";
  }
}

/** What is said of a request the provider took and then hung up on. */
const UNANSWERED =
  "the connection closed before an answer came. It may have been done all the same: look before asking for it again";

/** What went wrong on a client's server, sorted into the three that matter to whoever asked. */
export function mcpFailure(error: unknown, client?: Client): McpError {
  if (error instanceof McpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof StreamableHTTPError) {
    const status = error.code ?? -1;
    return status >= 400 && status < 500
      ? new McpError(message, "refused", status)
      : new McpError(message);
  }
  // The SDK raises the same error for an answer with an error in it, for a request it gave up on and
  // for a connection that closed. Only the first is the provider's: the second carries its own
  // limit, and by the third the client has let go of its transport.
  if (error instanceof ProtocolError && (!client || client.transport)) {
    const data = error.data as { timeout?: unknown; unanswered?: unknown } | undefined;
    if (data?.unanswered) return new McpError(UNANSWERED);
    return new McpError(message, data?.timeout !== undefined ? "unreachable" : "refused");
  }
  return new McpError(message);
}

export type UpstreamOptions = {
  url: string;
  /** The connection's token (`mcpTokenHeaders`), never seen downstream, and what else is asked for. */
  headers?: Record<string, string>;
  /** What makes the requests, when the server's URL is one the platform's fetch may not follow. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
};

/** How long an answer that arrived with the end of its stream has to be read before it is missed. */
const LAST_WORDS_MS = 250;

/**
 * The answer to a request as a stream, watched for its end. A provider that hangs up without having
 * answered (it was restarted, say) leaves the SDK waiting for as long as the call may take. A stream
 * whose events have ids is one the SDK picks up again itself, so that is left to it.
 */
function watched(response: Response, ended: () => void): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;
  const decoder = new TextDecoder();
  let resumable = false;
  let line = "\n";
  const over = () => {
    if (!resumable) setTimeout(ended, LAST_WORDS_MS);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          over();
          controller.close();
          return;
        }
        line += decoder.decode(value, { stream: true });
        resumable ||= /[\r\n]id:/.test(line);
        line = line.slice(-3);
        controller.enqueue(value);
      } catch (error) {
        over();
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  const { status, statusText, headers } = response;
  return new Response(body, { status, statusText, headers });
}

/** How long saying goodbye to a provider may take before the connection is dropped all the same. */
const GOODBYE_MS = 5_000;

/**
 * A client on the upstream server, already initialised. The caller closes it: one connection per
 * request keeps a slow provider from holding a pool hostage, which a skeleton can afford.
 *
 * Closing it first lets a cancellation out that is still on its way, then ends the session the
 * provider keeps for it (`DELETE` with its id), which the SDK leaves to whoever opened it: a client
 * per request would otherwise leave a session there per request.
 */
export async function openUpstream(options: UpstreamOptions): Promise<Client> {
  const client = new Client({ name: "perch", version: "1" }, { capabilities: {} });
  const call = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: { headers: { ...options.headers } },
    // Bun ends a request that has been quiet for five minutes; a tool may take longer than that, and
    // whoever asked has a limit of their own.
    fetch: async (input: string | URL, init?: RequestInit) => {
      const response = await call(String(input), { ...init, timeout: false } as RequestInit);
      const streamed = response.headers.get("content-type")?.startsWith("text/event-stream");
      if (!response.ok || !streamed || typeof init?.body !== "string") return response;
      const { id } = JSON.parse(init.body) as { id?: number };
      if (id === undefined) return response;
      // Said to the client as the provider would have: one that did answer has nobody waiting for it.
      return watched(response, () =>
        transport.onmessage?.({
          jsonrpc: "2.0",
          id,
          error: {
            code: ErrorCode.ConnectionClosed,
            message: UNANSWERED,
            data: { unanswered: true },
          },
        }),
      );
    },
  });
  const said = new Set<Promise<unknown>>();
  const send = transport.send.bind(transport);
  transport.send = (message, sendOptions) => {
    const sent = send(message, sendOptions);
    if ("method" in message && !("id" in message)) {
      const done = sent.catch(() => undefined).finally(() => said.delete(done));
      said.add(done);
    }
    return sent;
  };
  const drop = client.close.bind(client);
  client.close = async () => {
    const goodbye = Promise.all(said)
      .then(() => transport.terminateSession())
      .catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, GOODBYE_MS);
    });
    await Promise.race([goodbye, enough]);
    clearTimeout(timer);
    await drop();
  };
  try {
    await client.connect(transport);
  } catch (error) {
    // Never repeat the request: its headers carry the token.
    throw mcpFailure(error);
  }
  return client;
}

/**
 * One tool call that has `timeoutMs` to answer. When it does not, the provider is told to stop and
 * the error says so; the call may have been carried out all the same.
 */
export async function callUpstreamTool(
  client: Client,
  input: { tool: string; args: Record<string, unknown>; timeoutMs: number },
): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort("Perch stopped waiting for the answer"),
    input.timeoutMs,
  );
  try {
    return await client.callTool({ name: input.tool, arguments: input.args }, undefined, {
      signal: limit.signal,
      // The SDK's own limit of a minute stays out of the way of this one.
      timeout: input.timeoutMs + 60_000,
    });
  } catch (error) {
    if (limit.signal.aborted) {
      throw new McpError(`no answer in ${Math.round(input.timeoutMs / 1000)} s`, "timed_out");
    }
    throw mcpFailure(error, client);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The two ends of a text stream, as much of one as a transport needs. `RunnerStream` is one
 * (spec §7.6); this package does not know that, and does not need to.
 */
export type LineStream = {
  send(data: string): void;
  onMessage(handler: (data: string) => void): () => void;
  onClose(handler: () => void): () => void;
  close(): void;
  readonly closed: boolean;
};

/**
 * MCP over a runner's data stream (spec §7.6 `mcp.spawn`; task 3.24).
 *
 * MCP's stdio transport is newline-delimited JSON and a runner stream carries text frames, so a
 * server the runner spawned speaks the same protocol as one behind a URL — this is the adapter
 * between the two, and the gateway above it cannot tell the difference.
 */
class StreamTransport {
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private rest = "";
  private stop: (() => void) | null = null;

  constructor(private readonly stream: LineStream) {}

  async start(): Promise<void> {
    const unsubscribe = this.stream.onMessage((data) => this.take(data));
    const unclose = this.stream.onClose(() => this.onclose?.());
    this.stop = () => {
      unsubscribe();
      unclose();
    };
  }

  async send(message: unknown): Promise<void> {
    if (this.stream.closed) throw new McpError("the server's stream has closed");
    this.stream.send(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    this.stop?.();
    this.stop = null;
    this.stream.close();
  }

  /**
   * Frames are not lines: one frame can carry several, or half of one. A frame that ends without
   * a newline is kept until the rest of it arrives — except that a whole message with nothing
   * after it is a whole message, which is what a sender that frames per message produces.
   */
  private take(data: string): void {
    this.rest += data;
    const lines = this.rest.split("\n");
    this.rest = lines.pop() ?? "";
    if (lines.length === 0 && whole(this.rest)) {
      lines.push(this.rest);
      this.rest = "";
    }
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      try {
        this.onmessage?.(JSON.parse(text));
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
}

/** Whether a buffer is a complete JSON message rather than the first half of one. */
function whole(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * A client on a server the runner is hosting, already initialised. The caller closes it, which
 * closes the stream, which is what stops the process.
 */
export async function openLocal(stream: LineStream): Promise<Client> {
  const client = new Client({ name: "perch", version: "1" }, { capabilities: {} });
  try {
    // The SDK types its transports nominally; this is one structurally, which is the whole of
    // what it uses.
    await client.connect(new StreamTransport(stream) as never);
  } catch (error) {
    throw new McpError(
      `could not reach the runner's MCP server: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return client;
}

/** Far more pages than any provider has: past it, its list is going round in circles. */
const MAX_PAGES = 200;

/** What the upstream says it can do, every page of it, as plain data. */
export async function listUpstreamTools(client: Client): Promise<UpstreamTool[]> {
  const tools: UpstreamTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined).catch((error) => {
      throw mcpFailure(error, client);
    });
    for (const tool of page.tools) {
      tools.push({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
      });
    }
    cursor = page.nextCursor;
    if (cursor && (seen.has(cursor) || seen.size >= MAX_PAGES)) {
      throw new McpError("its list of tools does not end");
    }
    if (cursor) seen.add(cursor);
  } while (cursor);
  return tools;
}

/**
 * The tools a caller may actually see. `null` means the grant did not narrow anything, which is
 * every tool; a list narrows it, and a name that is not on it does not exist as far as the caller
 * is concerned — a tool nobody may call should not be advertised either (spec §7.5).
 */
export function allowed(
  tools: UpstreamTool[],
  allowList: readonly string[] | null,
): UpstreamTool[] {
  if (!allowList) return tools;
  const permitted = new Set(allowList);
  return tools.filter((tool) => permitted.has(tool.name));
}

/** Whether a call is one this caller may make at all. */
export function permits(allowList: readonly string[] | null, tool: string): boolean {
  return !allowList || allowList.includes(tool);
}

/**
 * A stable fingerprint of a call's arguments for the audit log (spec §7.5 "args hash"): enough to
 * tell two calls apart and to spot a repeat, and useless for recovering what was in them.
 */
export async function argsHash(args: unknown): Promise<string> {
  const canonical = JSON.stringify(sorted(args));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Key order should not change a hash, so the same call always fingerprints the same way. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return Object.fromEntries(entries.map(([key, inner]) => [key, sorted(inner)]));
  }
  return value;
}
