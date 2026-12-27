import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  TUNNEL_WINDOW,
  type TunnelFrame,
} from "@perch/events";
import { HttpTunnel } from "../src/http-tunnel.ts";
import { PortTable } from "../src/ports.ts";
import { createStreamPair, streamOverSocket } from "../src/streams.ts";

/**
 * Task 1.19, ADR-0091: the runner's half of the preview tunnel over a real socket — the same shape
 * `perch runner connect` has, where the stream is a client WebSocket the runner opened.
 *
 * A client socket in Bun discards whatever it has not written yet the moment `close()` is called,
 * so a runner that hangs up on its own answer loses the tail of it — a page arriving short, with
 * no error anywhere to say so. The runner says `end` and leaves the hang-up to the api.
 */

const BODY = "a".repeat(200_000);

let dev: ReturnType<typeof Bun.serve> | null = null;
let api: ReturnType<typeof Bun.serve> | null = null;
let devPort = 0;

const sessions = new Map<string, Session>();

/** What the stand-in api collected from one round trip through the tunnel. */
type Answer = {
  status: number;
  bytes: number;
  /** Who hung up once the whole answer had arrived. */
  hungUpBy: "api" | "runner";
};

type Session = {
  status: number;
  bytes: number;
  settle: (answer: Answer) => void;
};

/** Long enough for a hang-up on loopback to have arrived, short enough to be a test. */
const GRACE_MS = 500;

beforeAll(() => {
  // The "laptop's" dev server: it echoes what it is given, streaming as it goes.
  dev = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => new Response(request.body, { headers: { "content-type": "text/plain" } }),
  });
  devPort = dev.port as number;

  // The stand-in api: sends the request body, collects the answer, and hangs up on `end`.
  api = Bun.serve<Session>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const session = sessions.get(new URL(request.url).pathname.split("/").pop() ?? "");
      if (!session) return new Response("no such stream", { status: 404 });
      if (server.upgrade(request, { data: session })) return undefined as unknown as Response;
      return new Response("expected a websocket", { status: 426 });
    },
    websocket: {
      open(ws) {
        // The body in 16 KiB chunks, then the end marker, exactly as the api's side sends it.
        const bytes = new TextEncoder().encode(BODY);
        for (let at = 0; at < bytes.length; at += 16_384) {
          ws.send(encodeTunnelFrame({ kind: "bytes", data: bytes.subarray(at, at + 16_384) }));
        }
        ws.send(encodeTunnelFrame({ kind: "end" }));
      },
      async message(ws, raw) {
        const frame = decodeTunnelFrame(String(raw));
        if (!frame) return;
        const session = ws.data;
        if (frame.kind === "head") session.status = frame.status;
        if (frame.kind === "bytes") session.bytes += frame.data.byteLength;
        if (frame.kind !== "end") return;
        // The answer is complete. A runner that hangs up on it has closed by now; one that leaves
        // the hang-up to the api is still here, and the api is the side that may close safely.
        await Bun.sleep(GRACE_MS);
        if (ws.readyState !== 1) return;
        session.settle({ status: session.status, bytes: session.bytes, hungUpBy: "api" });
        ws.close(1000, "done");
      },
      close(ws) {
        // Reached first only when the runner hung up on its own answer.
        ws.data.settle({ status: ws.data.status, bytes: ws.data.bytes, hungUpBy: "runner" });
      },
    },
  });
});

afterAll(() => {
  dev?.stop(true);
  api?.stop(true);
});

/** One round trip: the runner's tunnel against the stand-in api, over a real client socket. */
async function roundTrip(): Promise<Answer> {
  let settle: (answer: Answer) => void = () => {};
  const answered = new Promise<Answer>((resolve) => {
    settle = resolve;
  });
  const tunnel = new HttpTunnel({
    streams: {
      open: (token) =>
        new Promise((resolve, reject) => {
          sessions.set(token, { status: 0, bytes: 0, settle });
          const ws = new WebSocket(`${api?.url.href.replace("http", "ws")}stream/${token}`);
          const stream = streamOverSocket(ws);
          ws.addEventListener("open", () => resolve(stream), { once: true });
          ws.addEventListener("error", () => reject(new Error("stream socket failed")), {
            once: true,
          });
        }),
    },
  });
  await tunnel.open({
    workspace_id: crypto.randomUUID(),
    user_id: crypto.randomUUID(),
    cap: "a capability token the api minted",
    port: devPort,
    path: "/echo",
    method: "POST",
    headers: [["content-type", "text/plain"]],
  });
  return answered;
}

describe("the runner's tunnel over a real socket (task 1.19)", () => {
  test("a 200 KB answer comes back whole, and the api is the one that hangs up", async () => {
    const answer = await roundTrip();
    expect(answer.status).toBe(200);
    expect(answer.bytes).toBe(BODY.length);
    expect(answer.hungUpBy).toBe("api");
  }, 30_000);
});

describe("what the dev server answered, and for how long it is read", () => {
  const ask = async (
    port: number,
    path: string,
    more: Partial<Parameters<HttpTunnel["open"]>[0]> = {},
    tunnel = new HttpTunnel(),
  ) => {
    const { stream_token } = await tunnel.open({
      workspace_id: crypto.randomUUID(),
      user_id: crypto.randomUUID(),
      cap: "test",
      port,
      path,
      method: "GET",
      headers: [["accept-encoding", "gzip"]],
      ...more,
    });
    const { a, b } = createStreamPair();
    const frames: TunnelFrame[] = [];
    a.onMessage((raw) => {
      const frame = decodeTunnelFrame(raw);
      if (frame) frames.push(frame);
    });
    tunnel.attachToken(stream_token, b);
    return { api: a, frames };
  };
  const until = async (done: () => boolean) => {
    const stop = Date.now() + 5_000;
    while (!done()) {
      if (Date.now() > stop) throw new Error("timed out");
      await Bun.sleep(10);
    }
  };

  test("a compressed answer crosses unpacked, and no longer says it is packed", async () => {
    const packed = Bun.gzipSync(Buffer.from("<h1>hello</h1>"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(packed, { headers: { "content-encoding": "gzip" } }),
    });
    try {
      const { frames } = await ask(server.port ?? 0, "/");
      await until(() => frames.some((frame) => frame.kind === "end"));
      const head = frames.find((frame) => frame.kind === "head");
      const headers = new Headers(head?.kind === "head" ? head.headers : []);
      expect(headers.get("content-encoding")).toBeNull();
      expect(headers.get("content-length")).toBeNull();
      const body = Buffer.concat(frames.flatMap((f) => (f.kind === "bytes" ? [f.data] : [])));
      expect(body.toString()).toBe("<h1>hello</h1>");
    } finally {
      server.stop(true);
    }
  });

  test("an event stream is let go of when the api hangs up", async () => {
    let reading = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        reading += 1;
        request.signal.addEventListener("abort", () => {
          reading -= 1;
        });
        return new Response(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(20);
              controller.enqueue(new TextEncoder().encode("data: tick\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const { api: stream, frames } = await ask(server.port ?? 0, "/events");
      await until(() => frames.some((frame) => frame.kind === "bytes"));
      expect(reading).toBe(1);
      stream.close();
      await until(() => reading === 0);
    } finally {
      server.stop(true);
    }
  });

  test("no more is read from the dev server than the api has room for", async () => {
    let made = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              made += 65_536;
              controller.enqueue(new Uint8Array(65_536));
              if (made >= 8 * TUNNEL_WINDOW) controller.close();
            },
          }),
        ),
    });
    try {
      const { api: stream, frames } = await ask(server.port ?? 0, "/", { window: TUNNEL_WINDOW });
      const arrived = () =>
        frames.reduce((sum, one) => sum + (one.kind === "bytes" ? one.data.byteLength : 0), 0);
      await until(() => arrived() >= TUNNEL_WINDOW);
      await Bun.sleep(100);
      expect(arrived()).toBe(TUNNEL_WINDOW);
      for (let taken = 0; taken < 8 * TUNNEL_WINDOW; taken = arrived()) {
        stream.send(encodeTunnelFrame({ kind: "ack", bytes: arrived() - taken }));
        await Bun.sleep(5);
        if (frames.some((one) => one.kind === "end")) break;
        stream.send(encodeTunnelFrame({ kind: "ack", bytes: TUNNEL_WINDOW }));
      }
      await until(() => frames.some((one) => one.kind === "end"));
      expect(arrived()).toBe(8 * TUNNEL_WINDOW);
    } finally {
      server.stop(true);
    }
  });

  test("it is dialled where it is bound, which is not always 127.0.0.1", async () => {
    const six = Object.values(networkInterfaces()).some((all) =>
      all?.some((one) => one.address === "::1"),
    );
    // Linux answers on all of 127.0.0.0/8; on a Mac it is `::1` that `localhost` may mean.
    const address = six ? "::1" : "127.0.0.2";
    if (!six && process.platform !== "linux") return;
    const server = Bun.serve({ port: 0, hostname: address, fetch: () => new Response("here") });
    const port = server.port ?? 0;
    try {
      const table = new PortTable({ root: "/nowhere" });
      const tunnel = new HttpTunnel({ port: ({ port }) => table.find(port) });
      const { frames } = await ask(port, "/", {}, tunnel);
      await until(() => frames.some((one) => one.kind === "end" || one.kind === "error"));
      expect(frames.map((one) => one.kind)).toEqual(["head", "bytes", "end"]);
    } finally {
      server.stop(true);
    }
  });

  test("a socket has the app's headers, and what is said before it opens waits its turn", async () => {
    const heard: string[] = [];
    let asked = new Headers();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request, self) {
        asked = request.headers;
        await Bun.sleep(100);
        return self.upgrade(request) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        message(_socket, message) {
          heard.push(typeof message === "string" ? message : `bytes ${[...message]}`);
        },
      },
    });
    try {
      const { api: stream } = await ask(server.port ?? 0, "/ws", {
        upgrade: true,
        headers: [
          ["host", "127.0.0.1:5173"],
          ["cookie", "sid=abc"],
          ["origin", "https://preview.perch.test"],
          ["sec-websocket-key", "the browser's own"],
        ],
      });
      for (let i = 0; i < 5; i += 1) {
        stream.send(encodeTunnelFrame({ kind: "text", text: `m${i}` }));
        await Bun.sleep(1);
      }
      stream.send(encodeTunnelFrame({ kind: "bytes", data: new Uint8Array([1, 2, 255]) }));
      await until(() => heard.length === 6);
      expect(heard).toEqual(["m0", "m1", "m2", "m3", "m4", "bytes 1,2,255"]);
      expect(asked.get("cookie")).toBe("sid=abc");
      expect(asked.get("host")).toBe("127.0.0.1:5173");
      expect(asked.get("origin")).toBeNull();
      expect(asked.get("sec-websocket-key")).not.toBe("the browser's own");
      stream.close();
    } finally {
      server.stop(true);
    }
  });
});
