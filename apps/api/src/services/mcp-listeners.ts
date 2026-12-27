/**
 * Who is listening at the MCP gateway (spec §7.5; ADR-0219).
 *
 * An MCP client opens a stream beside its requests and hears on it when the list of tools is no
 * longer what it was. The gateway keeps no session, so it used to end that stream at once, and a
 * client takes that for a dropped line and opens another a second later, for as long as it runs.
 * Here the stream stays open and costs nothing while nothing happens: what may change a session's
 * tools is on the bus already.
 *
 * It says that something changed and never what: the client asks again, and is answered as anybody
 * who asks is.
 */
import type { Bus } from "@perch/bus";

export type Listener = {
  workspaceId: string;
  connectionId: string;
  sessionId: string;
  /** The person whose membership the session's token stands on. */
  personId: string;
  /** When that token runs out. */
  until: number;
  /** Ends when the client goes away. */
  signal?: AbortSignal;
};

type Open = Listener & { tell: () => void; end: () => void };

/** Often enough that no proxy on the way takes the line for a dead one. */
const KEEP_ALIVE_MS = 25_000;

const CHANGED = `event: message\ndata: ${JSON.stringify({
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
})}\n\n`;

export class McpListeners {
  private readonly listeners = new Set<Open>();

  constructor(private readonly bus: Bus) {}

  /** Follows what changes the tools behind a stream, or ends it. Returns the way to stop. */
  start(): () => void {
    const changed = (connectionId: string) =>
      this.each((one) => one.connectionId === connectionId, "tell");
    const stops = [
      this.bus.subscribe("connection.grant_added", (e) => changed(e.payload.connectionId)),
      this.bus.subscribe("connection.grant_removed", (e) => changed(e.payload.connectionId)),
      this.bus.subscribe("connection.revoked", ({ payload }) =>
        this.each((one) => one.connectionId === payload.connectionId, "end"),
      ),
      this.bus.subscribe("session.status", ({ payload }) => {
        if (payload.status !== "ended") return;
        this.each((one) => one.sessionId === payload.sessionId, "end");
      }),
      this.bus.subscribe("member.removed", ({ payload }) =>
        this.each(
          (one) => one.workspaceId === payload.workspaceId && one.personId === payload.userId,
          "end",
        ),
      ),
    ];
    return () => {
      for (const stop of stops) stop();
      this.each(() => true, "end");
    };
  }

  get size(): number {
    return this.listeners.size;
  }

  /** The stream itself, open until the client, the session, the token or the connection goes. */
  stream(who: Listener): Response {
    const encoder = new TextEncoder();
    let release = () => {};
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            // The client went away a moment ago, and nobody else is to miss the news for it.
            release();
          }
        };
        const end = () => {
          release();
          try {
            controller.close();
          } catch {
            // As above: it is closed already.
          }
        };
        const open: Open = { ...who, tell: () => write(CHANGED), end };
        const beat = setInterval(() => write(":\n\n"), KEEP_ALIVE_MS);
        const expiry = setTimeout(end, Math.max(0, who.until - Date.now()));
        beat.unref?.();
        expiry.unref?.();
        release = () => {
          release = () => {};
          clearInterval(beat);
          clearTimeout(expiry);
          this.listeners.delete(open);
        };
        this.listeners.add(open);
        who.signal?.addEventListener("abort", () => release(), { once: true });
        if (who.signal?.aborted) release();
        // Something to send, so that the client has its answer now and not with the first change.
        write(":\n\n");
      },
      cancel: () => release(),
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  private each(which: (one: Open) => boolean, act: "tell" | "end"): void {
    for (const one of [...this.listeners]) if (which(one)) one[act]();
  }
}
