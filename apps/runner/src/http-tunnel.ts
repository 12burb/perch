/**
 * `http.open` (spec §7.6; task 1.19, ADR-0086): the runner's half of the preview tunnel.
 *
 * A local runner is somewhere the api cannot route to — a laptop behind NAT, usually — so a preview
 * on it travels the other way round, back through the WebSocket the runner opened. The api asks for
 * `http.open`, gets a stream token, and everything the browser said and the dev server answered
 * crosses that stream in the frames of `@perch/events/http-tunnel`.
 *
 * The runner is the one making the request here, so it only ever reaches its own machine: the port has
 * to be one this machine is listening on, held by a project of the workspace that asks (ADR-0209), and
 * it is dialled where it is bound. Bodies go as fast as whoever they are for takes them, both ways.
 */
import {
  decodeTunnelFrame,
  dialAddress,
  encodeTunnelFrame,
  type ListeningPort,
  type RunnerRequestParams,
  type RunnerStream,
  TUNNEL_WINDOW,
  type TunnelFrame,
  TunnelInflow,
  TunnelOutflow,
} from "@perch/events";
import { ask, asUnpacked, ConnectionFailed, socketHeaders } from "@perch/preview";
import type { StreamOpener } from "./streams.ts";

/** A stream token is claimed within this window or forgotten. */
const OPEN_TIMEOUT_MS = 30_000;

/**
 * How long the runner leaves a finished stream open waiting for the api to hang up (ADR-0091).
 * Only insurance: the api closes the moment it has the whole answer.
 */
const LINGER_MS = 30_000;

/**
 * The last word on a stream, without hanging up on it (ADR-0091).
 *
 * A client WebSocket in Bun throws away whatever it has not written yet when `close()` is called,
 * so the side that sent the last frames is never the side that may close: a 200 KB page would
 * arrive with its tail missing and no error anywhere. The runner says `end` and leaves the socket
 * to the api, which closes as soon as it has everything. The timer is for an api that never does.
 */
function finish(stream: RunnerStream): void {
  if (stream.closed) return;
  const timer = setTimeout(() => stream.close(), LINGER_MS);
  timer.unref?.();
  stream.onClose(() => clearTimeout(timer));
}

type Pending = {
  params: RunnerRequestParams<"http.open">;
  /** Where this machine reaches the port. */
  host: string;
  timer: ReturnType<typeof setTimeout>;
};

export type HttpTunnelOptions = {
  streams?: StreamOpener;
  /** What is on a port, if it may be reached for this; it throws when it may not. */
  port?: (params: RunnerRequestParams<"http.open">) => Promise<ListeningPort | undefined>;
  log?: (line: string) => void;
};

export class HttpTunnel {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly options: HttpTunnelOptions = {}) {}

  /** Registers the request and answers with the token the stream will arrive under. */
  async open(
    params: RunnerRequestParams<"http.open">,
  ): Promise<{ stream_token: string; window?: number }> {
    const host = dialAddress((await this.options.port?.(params))?.address);
    const token = crypto.randomUUID();
    const timer = setTimeout(() => this.pending.delete(token), OPEN_TIMEOUT_MS);
    timer.unref?.();
    this.pending.set(token, { params, host, timer });
    // The socket runner opens the stream itself; the in-process runner pairs it when the api asks.
    if (this.options.streams) {
      this.options.streams
        .open(token)
        .then((stream) => this.attachToken(token, stream))
        .catch(() => {
          this.pending.delete(token);
        });
    }
    // An api that says it acknowledges what it takes knows what an acknowledgement is.
    return { stream_token: token, ...(params.window ? { window: TUNNEL_WINDOW } : {}) };
  }

  /** The api (in-process) or the socket client hands over the stream for a token. */
  attachToken(token: string, stream: RunnerStream): boolean {
    const entry = this.pending.get(token);
    if (!entry) {
      stream.close();
      return false;
    }
    clearTimeout(entry.timer);
    this.pending.delete(token);
    const relay = entry.params.upgrade ? relaySocket : relayRequest;
    relay(stream, entry.params, authority(entry.host, entry.params.port)).catch(
      (error: unknown) => {
        const message =
          error instanceof ConnectionFailed
            ? `nothing is listening on port ${entry.params.port}`
            : describe(error);
        this.options.log?.(`http.open failed: ${message}`);
        send(stream, { kind: "error", message });
        finish(stream);
      },
    );
    return true;
  }

  close(): void {
    for (const [token, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(token);
    }
  }
}

function send(stream: RunnerStream, frame: TunnelFrame): void {
  if (!stream.closed) stream.send(encodeTunnelFrame(frame));
}

/** A host and a port as a URL has them: an IPv6 address wears brackets. */
function authority(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Frames as they arrive, in order, until the stream closes. */
function frames(stream: RunnerStream): AsyncIterable<TunnelFrame> {
  const queue: TunnelFrame[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const nudge = () => {
    const resume = wake;
    wake = null;
    resume?.();
  };
  stream.onMessage((raw) => {
    const frame = decodeTunnelFrame(raw);
    if (frame) queue.push(frame);
    nudge();
  });
  stream.onClose(() => {
    done = true;
    nudge();
  });
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

/** One plain HTTP round trip: the request's body in, the response's head and body out. */
async function relayRequest(
  stream: RunnerStream,
  params: RunnerRequestParams<"http.open">,
  at: string,
): Promise<void> {
  const hasBody = params.method !== "GET" && params.method !== "HEAD";
  const out = new TunnelOutflow(params.window);
  const asked = new TunnelInflow({
    ack: (bytes) => params.window && send(stream, { kind: "ack", bytes }),
    leave: () => {},
  });
  stream.onMessage((raw) => {
    const frame = decodeTunnelFrame(raw);
    if (frame?.kind === "bytes") asked.push(frame.data);
    else if (frame?.kind === "end") asked.end();
    else if (frame?.kind === "ack") out.taken(frame.bytes);
  });
  // The browser that asked is gone: so is the request. An event stream (every dev server's reload
  // channel) would otherwise be read here, for nobody, for as long as the dev server runs.
  const gone = new AbortController();
  stream.onClose(() => {
    gone.abort(new Error("the browser has left"));
    asked.fail(new Error("the browser has left"));
    out.close();
  });
  const answer = await ask(
    `http://${at}${params.path.startsWith("/") ? params.path : `/${params.path}`}`,
    {
      method: params.method,
      headers: new Headers(params.headers),
      body: hasBody ? asked.body : null,
      signal: gone.signal,
    },
  );
  // The api needs the page readable, to put the inspector in it: its coding stays here.
  const headers = new Headers(answer.headers);
  asUnpacked(headers);
  send(stream, {
    kind: "head",
    status: answer.status,
    statusText: answer.statusText,
    headers: [...headers.entries()] as [string, string][],
  });
  if (answer.body) {
    const reader = answer.body.getReader();
    // Nobody is reading any more: an event stream would otherwise stay open on the dev server.
    stream.onClose(() => void reader.cancel().catch(() => {}));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for await (const data of out.pieces(value)) send(stream, { kind: "bytes", data });
    }
  }
  send(stream, { kind: "end" });
  finish(stream);
}

/** A WebSocket upgrade, relayed frame for frame until either side hangs up. */
async function relaySocket(
  stream: RunnerStream,
  params: RunnerRequestParams<"http.open">,
  at: string,
): Promise<void> {
  const url = `ws://${at}${params.path.startsWith("/") ? params.path : `/${params.path}`}`;
  const protocols = (params.protocols ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  // Bun takes headers here, which the standard's constructor does not.
  const Ctor = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string>; protocols?: string[] },
  ) => WebSocket;
  const socket = new Ctor(url, {
    headers: socketHeaders(params.headers),
    ...(protocols.length > 0 ? { protocols } : {}),
  });
  socket.binaryType = "arraybuffer";
  // What the browser says before the dev server has answered waits in here, in its order.
  const said = frames(stream);
  let opened = false;
  const answered = new Promise<void>((settle) => {
    socket.addEventListener("open", () => {
      opened = true;
      send(stream, { kind: "open", protocol: socket.protocol ?? "" });
      settle();
    });
    socket.addEventListener("close", () => settle());
    stream.onClose(settle);
  });
  socket.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as string | ArrayBuffer;
    if (typeof data === "string") send(stream, { kind: "text", text: data });
    else send(stream, { kind: "bytes", data: new Uint8Array(data) });
  });
  socket.addEventListener("close", (event: CloseEvent) => {
    send(stream, { kind: "close", code: closeCode(event.code), reason: event.reason ?? "" });
    finish(stream);
  });
  socket.addEventListener("error", () => {
    if (!opened) send(stream, { kind: "error", message: "the dev server refused the socket" });
    finish(stream);
  });

  await answered;
  if (opened) {
    for await (const frame of said) {
      if (socket.readyState !== WebSocket.OPEN) break;
      if (frame.kind === "text") socket.send(frame.text);
      else if (frame.kind === "bytes") socket.send(frame.data);
      else if (frame.kind === "close" || frame.kind === "end") break;
    }
  }
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(1000, "done");
  }
}

/** 1005 and 1006 mean "no code was given" and may not be sent back on the wire. */
function closeCode(code: number): number {
  return code === 1005 || code === 1006 || code < 1000 ? 1000 : code;
}
