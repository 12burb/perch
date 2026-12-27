/**
 * The preview tunnel, api side (spec §5.6 "for local runners the api tunnels HTTP/WS through the
 * runner's connection (§7.6 http.open)"; task 1.19, ADR-0086).
 *
 * A hosted runner shares a network with the api and is proxied to directly (task 1.18). A laptop is
 * not: it opened a WebSocket outward and that is the only way back. So the api asks it for
 * `http.open`, gets a stream token, and the whole exchange — the browser's request, the dev
 * server's answer, or a WebSocket relayed frame for frame — crosses that stream.
 */
import { errorText } from "@perch/db";
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  httpOpenResultSchema,
  type RunnerLink,
  type RunnerStream,
  TUNNEL_HEAD_TIMEOUT_MS,
  TUNNEL_WINDOW,
  type TunnelFrame,
  TunnelInflow,
  TunnelOutflow,
} from "@perch/events";
import {
  BROWSER_LEFT,
  downstreamHeaders,
  NO_ANSWER,
  type PublicAddress,
  upstreamHeaders,
} from "@perch/preview";
import { PerchError } from "../errors.ts";
import { runnerCall } from "./runners.ts";

export type TunnelTarget = {
  link: RunnerLink;
  port: number;
  workspaceId: string;
  userId: string;
  /** The one project whose port it may be, for a share of it. */
  projectId?: string;
  /** Where the browser has the preview, for the dev server to know. */
  address: PublicAddress;
};

function headersFor(request: Request, { port, address }: TunnelTarget): [string, string][] {
  return [...upstreamHeaders(request, { port, address }).entries()] as [string, string][];
}

/** Opens the stream `http.open` answered with, or says why it could not. */
async function openStream(
  target: TunnelTarget,
  params: { path: string; method: string; headers: [string, string][] } & {
    upgrade?: boolean;
    protocols?: string | null;
  },
): Promise<{ stream: RunnerStream; window: number | undefined }> {
  if (!target.link.openStream) {
    throw PerchError.conflict("this runner cannot open streams");
  }
  const raw = await runnerCall(target.link, "http.open", {
    workspace_id: target.workspaceId,
    user_id: target.userId,
    port: target.port,
    ...(target.projectId ? { project: target.projectId } : {}),
    path: params.path,
    method: params.method,
    headers: params.headers,
    window: TUNNEL_WINDOW,
    ...(params.upgrade ? { upgrade: true } : {}),
    ...(params.protocols ? { protocols: params.protocols } : {}),
  });
  const { stream_token, window } = httpOpenResultSchema.parse(raw);
  try {
    return { stream: await target.link.openStream(stream_token), window };
  } catch (error) {
    throw PerchError.upstream(errorText(error), {
      port: target.port,
    });
  }
}

/** Waits until the socket has let go of most of what it was given, for a runner that says nothing. */
async function written(stream: RunnerStream): Promise<void> {
  while (!stream.closed && (stream.pending ?? 0) > TUNNEL_WINDOW) await Bun.sleep(5);
}

/** One request through the tunnel, answered as a normal Response with a streamed body. */
export async function tunnelRequest(
  target: TunnelTarget,
  request: Request,
  path: string,
  options: {
    /** Path mode's `/p/<workspace>/<port>`, which the dev server's redirects are moved under. */
    prefix?: string;
    timeoutMs?: number;
  } = {},
): Promise<Response> {
  const { stream, window } = await openStream(target, {
    path,
    method: request.method,
    headers: headersFor(request, target),
  });

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let timer: Timer | undefined;
    const refuse = (error: PerchError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
      stream.close();
    };
    // Counted from the last that was sent or taken: an upload has as long as it takes.
    const wait = () => {
      clearTimeout(timer);
      if (settled) return;
      timer = setTimeout(
        () => refuse(PerchError.upstream(NO_ANSWER, { port: target.port })),
        options.timeoutMs ?? TUNNEL_HEAD_TIMEOUT_MS,
      );
    };
    wait();
    // Before the answer has begun nobody reads it who could stop, so the browser's leaving is heard here.
    const left = () => {
      refuse(PerchError.upstream(BROWSER_LEFT, { port: target.port }));
      stream.close();
    };
    if (request.signal.aborted) left();
    else request.signal.addEventListener("abort", left, { once: true });

    const out = new TunnelOutflow(window);
    const answer = new TunnelInflow({
      ack: (bytes) => {
        if (!stream.closed) stream.send(encodeTunnelFrame({ kind: "ack", bytes }));
      },
      // The browser left: the runner hears it and lets go of the dev server's answer.
      leave: () => stream.close(),
    });

    const onFrame = (frame: TunnelFrame) => {
      if (frame.kind === "ack") {
        out.taken(frame.bytes);
        wait();
      } else if (frame.kind === "head") {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const headers = downstreamHeaders(frame.headers, {
          target: { host: "127.0.0.1", port: target.port },
          address: target.address,
          ...(options.prefix ? { prefix: options.prefix } : {}),
        });
        resolve(
          new Response(frame.status === 204 || frame.status === 304 ? null : answer.body, {
            status: frame.status,
            statusText: frame.statusText,
            headers,
          }),
        );
      } else if (frame.kind === "bytes") {
        answer.push(frame.data);
      } else if (frame.kind === "end") {
        answer.end();
        stream.close();
      } else if (frame.kind === "error") {
        answer.fail(new Error(frame.message));
        refuse(PerchError.upstream(frame.message, { port: target.port }));
        stream.close();
      }
    };

    stream.onMessage((raw) => {
      const frame = decodeTunnelFrame(raw);
      if (frame) onFrame(frame);
    });
    stream.onClose(() => {
      out.close();
      // An answer that has not said `end` by now was cut off in the middle: the browser gets a broken
      // body rather than a page that quietly stops (ADR-0091).
      answer.fail(new Error("the preview's answer was cut short"));
      refuse(PerchError.conflict(`nothing is listening on port ${target.port} yet`));
    });

    // The request's body, in order and as fast as it is taken, then the end the runner waits for.
    const sendBody = async () => {
      if (request.body && request.method !== "GET" && request.method !== "HEAD") {
        const reader = request.body.getReader();
        stream.onClose(() => void reader.cancel().catch(() => {}));
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for await (const data of out.pieces(value)) {
            stream.send(encodeTunnelFrame({ kind: "bytes", data }));
            wait();
            if (window === undefined) await written(stream);
          }
        }
      }
      if (!stream.closed) stream.send(encodeTunnelFrame({ kind: "end" }));
    };
    // A body the browser broke off is not one that has ended.
    void sendBody().catch(() => stream.close());
  });
}

/** A socket through the tunnel: the browser's frames in, the dev server's out. */
export type TunnelSocket = {
  /** Resolves when the dev server accepted the upgrade; rejects when it did not. */
  ready: Promise<void>;
  send(frame: string | Uint8Array): void;
  close(): void;
};

/** Opens one. What the dev server says is handed on from its first word: the handlers come along. */
export async function tunnelSocket(
  target: TunnelTarget,
  request: Request,
  path: string,
  on: {
    message: (frame: string | Uint8Array) => void;
    close: (code: number, reason: string) => void;
  },
): Promise<TunnelSocket> {
  const { stream } = await openStream(target, {
    path,
    method: "GET",
    headers: headersFor(request, target),
    upgrade: true,
    protocols: request.headers.get("sec-websocket-protocol"),
  });

  let settle: (() => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let opened = false;

  stream.onMessage((raw) => {
    const frame = decodeTunnelFrame(raw);
    if (!frame) return;
    if (frame.kind === "open") {
      opened = true;
      settle?.();
    } else if (frame.kind === "text") {
      on.message(frame.text);
    } else if (frame.kind === "bytes") {
      on.message(frame.data);
    } else if (frame.kind === "close") {
      on.close(frame.code, frame.reason);
      stream.close();
    } else if (frame.kind === "error") {
      if (!opened) fail?.(new Error(frame.message));
      stream.close();
    }
  });
  stream.onClose(() => {
    if (opened) on.close(1000, "");
    else fail?.(new Error("the preview socket closed before it opened"));
  });

  return {
    ready,
    send(frame) {
      if (stream.closed) return;
      stream.send(
        encodeTunnelFrame(
          typeof frame === "string"
            ? { kind: "text", text: frame }
            : { kind: "bytes", data: frame },
        ),
      );
    },
    close() {
      if (!stream.closed) stream.send(encodeTunnelFrame({ kind: "close", code: 1000, reason: "" }));
      stream.close();
    },
  };
}
