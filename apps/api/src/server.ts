import type { Server } from "bun";
import type { BunWebSocketData } from "hono/bun";
import type { Booted } from "./boot.ts";
import { previewOriginOf, urlHost, WEB_DEV_PORT } from "./env.ts";
import { IDLE_TIMEOUT_S } from "./idle.ts";

export type RunningServer = {
  server: Server<BunWebSocketData>;
  /** Path-mode previews' own listener (ADR-0197). */
  previews: Server<BunWebSocketData>;
  url: string;
  /** The origin previews are given addresses on; undefined where this instance has none to give. */
  previewUrl: string | undefined;
  /** Closes both listeners and what is connected to them, and leaves the instance open. */
  stopListening: () => Promise<void>;
  stop: () => Promise<void>;
};

/** A listener whose port could not be had, in words. */
export class PortTaken extends Error {
  constructor(
    message: string,
    readonly listener: "perch" | "previews",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PortTaken";
  }
}

/** Whether a listener could not be had because something else is on the port. */
function isTaken(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "EADDRINUSE";
}

/**
 * The preview listener. A port nobody chose gives way to a free one: a second Perch on a machine is
 * ordinary, and in laptop mode the addresses follow, while a team instance without a PERCH_PREVIEW_URL
 * gives out none. One that was chosen does not, and neither does the one behind a PERCH_PREVIEW_URL,
 * which would go on leading to whatever has the port now.
 */
function listenForPreviews(
  booted: Booted,
  hostname: string,
  port: number,
): Server<BunWebSocketData> {
  const { env } = booted;
  const open = (at: number) =>
    Bun.serve({
      port: at,
      hostname,
      idleTimeout: IDLE_TIMEOUT_S,
      fetch: booted.previewApp.fetch,
      websocket: booted.ws.websocket,
    });
  // The app's own port plus one can be the web dev server's, which `bun run dev` takes for Perch's.
  if (env.mode === "laptop" && port === WEB_DEV_PORT) return open(0);
  try {
    return open(port);
  } catch (error) {
    if (!isTaken(error)) throw error;
    if (env.previewPortNamed || env.previewUrl) {
      throw new PortTaken(
        `port ${port}, which previews are served on, is taken: free it, or name another with PERCH_PREVIEW_PORT`,
        "previews",
        { cause: error },
      );
    }
    const server = open(0);
    booted.log.warn(
      { wanted: port, port: server.port },
      "the preview port is taken, so previews are on a free one until the next start; PERCH_PREVIEW_PORT chooses",
    );
    return server;
  }
}

function listen(booted: Booted, hostname: string, port: number): Server<BunWebSocketData> {
  try {
    return Bun.serve({
      port,
      hostname,
      idleTimeout: IDLE_TIMEOUT_S,
      fetch: booted.app.fetch,
      websocket: booted.ws.websocket,
    });
  } catch (error) {
    if (!isTaken(error)) throw error;
    // Bun says the same of an address that is not one of this machine's.
    const everywhere = ["localhost", "127.0.0.1", "0.0.0.0", "::", "::1"].includes(hostname);
    throw new PortTaken(
      everywhere
        ? `port ${port} is in use by another program`
        : `port ${port} on ${hostname} is in use, or ${hostname} is not an address of this machine`,
      "perch",
      { cause: error },
    );
  }
}

/**
 * Bun.serve with the Hono app and the /api/ws WebSocket handler (spec §7.2), and beside it the
 * preview listener: a port of its own is what gives previews an origin that is not Perch's.
 */
export function serve(
  booted: Booted,
  options: {
    port?: number;
    hostname?: string;
    /** Where previews go when PERCH_PREVIEW_PORT names nothing; a free port beside a free `port`. */
    previewPort?: number;
  } = {},
): RunningServer {
  const { env } = booted;
  const port = options.port ?? env.port;
  const hostname = options.hostname ?? env.host;
  const server = listen(booted, hostname, port);
  let previews: Server<BunWebSocketData>;
  try {
    previews = listenForPreviews(
      booted,
      hostname,
      env.previewPortNamed
        ? env.previewPort
        : (options.previewPort ?? (port === 0 ? 0 : env.previewPort)),
    );
  } catch (error) {
    server.stop(true);
    throw error;
  }
  const previewPort = previews.port ?? env.previewPort;
  const previewUrl = previewOriginOf(env, previewPort);
  if (server.port) booted.runners.listening(server.port);
  booted.previews.listening(previewPort, previewUrl);
  const url = `http://${urlHost(hostname)}:${server.port}`;
  booted.log.info(
    { url, previews: previewUrl ?? null, mode: env.mode, driver: booted.db.driver },
    "perch api listening",
  );
  if (!previewUrl && !env.previewDomain) {
    booted.log.warn(
      "previews are off: set PERCH_PREVIEW_URL to an origin of their own, such as this host on another port, or PERCH_PREVIEW_DOMAIN (docs/previews.md)",
    );
  }
  const stopListening = async () => {
    await Promise.all([server.stop(true), previews.stop(true)]);
  };
  return {
    server,
    previews,
    url,
    previewUrl,
    stopListening,
    stop: async () => {
      void stopListening();
      await booted.close();
    },
  };
}
