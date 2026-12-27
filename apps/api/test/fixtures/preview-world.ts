import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { createInProcessRunner } from "@perch/runner";
import { type RunningServer, serve } from "../../src/server.ts";
import { bootTestApp } from "../../src/testing.ts";

/**
 * A Perch in path mode with a dev server on this machine, for the tests of what a preview may do and
 * for whom (ADR-0197). A preview is asked for the way the web app does it: at the address the api
 * gives, never at one put together here.
 */

export const PAGE =
  "<!doctype html><html><head><title>dev</title></head><body><h1>hello from the dev server</h1></body></html>";

const PUBLIC = "http://localhost:3000";

/** The dev server: a page, a socket, an event stream, and answers that reach for more than theirs. */
function startDevServer(asked: string[]) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      asked.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/hmr") {
        if (server.upgrade(request)) return undefined as unknown as Response;
        return new Response("expected a websocket", { status: 426 });
      }
      if (url.pathname === "/plant") {
        const headers = new Headers({
          "content-type": "text/html",
          "service-worker-allowed": "/",
          "clear-site-data": '"cookies"',
        });
        for (const one of [
          "better-auth.session_token=theirs; Path=/api",
          "__Secure-better-auth.session_token=theirs; Path=/; Secure",
          "=better-auth.session_data=theirs; Path=/",
          "perch_preview_ticket=theirs; Path=/",
          "theme=dark; Path=/; Domain=localhost; HttpOnly",
        ]) {
          headers.append("set-cookie", one);
        }
        return new Response(PAGE, { headers });
      }
      if (url.pathname === "/events") {
        let beat: ReturnType<typeof setInterval>;
        return new Response(
          new ReadableStream({
            start(controller) {
              beat = setInterval(() => controller.enqueue("data: tick\n\n"), 50);
            },
            cancel() {
              clearInterval(beat);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/strict") {
        return new Response(PAGE, {
          headers: {
            "content-type": "text/html",
            "content-security-policy": "script-src 'unsafe-inline'",
          },
        });
      }
      if (url.pathname === "/whoami") {
        return Response.json({ cookie: request.headers.get("cookie") });
      }
      return new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
    websocket: {
      open(socket) {
        socket.send("connected");
      },
      message(socket, message) {
        socket.send(`echo:${String(message)}`);
      },
    },
  });
}

/** Asks until there is an answer, or says what never came. */
export async function until<T>(what: string, ask: () => T | Promise<T>, ms = 10_000) {
  for (const deadline = Date.now() + ms; ; await Bun.sleep(25)) {
    const answer = await ask();
    if (answer) return answer as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms and never saw: ${what}`);
  }
}

export async function startPreviewWorld() {
  const asked: string[] = [];
  const dev = startDevServer(asked);
  const devPort = dev.port as number;
  const booted = await bootTestApp({ PERCH_PUBLIC_URL: PUBLIC });
  const projectsDir = mkdtempSync(join(tmpdir(), "perch-preview-world-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 50 }));
  const running: RunningServer = serve(booted, { port: 0, hostname: "127.0.0.1" });
  /** Perch's own listener. The test reaches it at a port the public URL does not name. */
  const base = `http://localhost:${running.server.port}`;

  async function call<T>(
    path: string,
    as: string,
    init: { method?: string; json?: unknown } = {},
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { cookie: as, "content-type": "application/json", origin: PUBLIC },
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
    });
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as T };
  }

  async function signUp(name: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC },
      body: JSON.stringify({
        name,
        email: `${name.toLowerCase()}-origin@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    if (res.status !== 200) throw new Error(`${name} could not sign up: ${res.status}`);
    return res.headers
      .getSetCookie()
      .map((one) => one.split(";")[0] ?? "")
      .join("; ");
  }

  /** The workspace's owner, whose session this is. */
  const cookie = await signUp("Wren");
  const nest = await call<{ id: string }>("/api/workspaces", cookie, {
    method: "POST",
    json: { name: "Origin Nest" },
  });
  const ws = nest.body.id;
  const site = await call<{ id: string }>(`/api/workspaces/${ws}/projects`, cookie, {
    method: "POST",
    json: { name: "Site" },
  });
  const listing = `/api/workspaces/${ws}/projects/${site.body.id}/previews`;

  type Listed = {
    ports: { port: number; url: string; ticket: string }[];
    shares: { id: string }[];
  };
  const list = async (as = cookie) => (await call<Listed>(listing, as)).body;

  // The runner's poller has to have reported the port before the listing has it.
  const listed = await until("the port is listed", async () =>
    (await list()).ports.find((one) => one.port === devPort),
  );
  // An address on Perch's own origin would be read as this listener's, which is Perch's.
  const { origin } = new URL(listed.url);
  const previews = origin === PUBLIC ? base : origin;

  return {
    booted,
    running,
    base,
    /** The origin the api gives preview addresses on. */
    previews,
    devPort,
    /** Every path the dev server was asked for, in order. */
    asked,
    cookie,
    ws,
    call,
    list,
    /** The path `list` asks. */
    listing,

    /** Somebody else, in the workspace. */
    async member(name: string): Promise<{ id: string; cookie: string }> {
      const as = await signUp(name);
      const me = await call<{ id: string }>("/api/me", as);
      await booted.db.db
        .insert(schema.memberships)
        .values({ workspaceId: ws, userId: me.body.id, role: "member" });
      return { id: me.body.id, cookie: as };
    },

    /** How an owner takes them out of it again; the status it answered with. */
    async remove(userId: string): Promise<number> {
      const path = `/api/workspaces/${ws}/members/${userId}`;
      return (await call(path, cookie, { method: "DELETE" })).status;
    },

    /** Ends the session behind a cookie, the way the web app does. */
    async signOut(as: string): Promise<void> {
      const out = await call("/api/auth/sign-out", as, { method: "POST", json: {} });
      if (out.status !== 200) throw new Error(`could not sign out: ${out.status}`);
    },

    async share(as: string): Promise<{ id: string; token: string }> {
      const made = await call<{ id: string; url: string }>(`${listing}/${devPort}/share`, as, {
        method: "POST",
        json: { public: true, expires_in_hours: 2 },
      });
      if (made.status !== 201) throw new Error(`no share was made: ${made.status}`);
      return {
        id: made.body.id,
        token: new URL(made.body.url).searchParams.get("perch_share") ?? "",
      };
    },

    /** An HMR socket through the preview, already talking, and what became of it. */
    async openSocket(headers: Record<string, string>, query = "") {
      const address = `${previews.replace("http", "ws")}/p/${ws}/${devPort}/hmr${query}`;
      const socket = new WebSocket(address, { headers } as unknown as string[]);
      const said: string[] = [];
      const state: { closed: number | null } = { closed: null };
      socket.addEventListener("message", (event: MessageEvent) => said.push(String(event.data)));
      socket.addEventListener("close", (event: CloseEvent) => {
        state.closed = event.code;
      });
      await until("the socket is talking", () => said.includes("connected"));
      return { socket, said, state };
    },

    /** An event stream through the preview, already sending, and whether it has ended. */
    async openEvents(headers: Record<string, string>, query = "") {
      const answer = await fetch(`${previews}/p/${ws}/${devPort}/events${query}`, { headers });
      const reader = answer.body?.getReader();
      const first = new TextDecoder().decode((await reader?.read())?.value);
      if (!first.includes("tick")) throw new Error(`no events: ${answer.status} ${first}`);
      const state = { ended: false };
      (async () => {
        try {
          while (!(await reader?.read())?.done);
        } catch {
          // Cut off is ended too.
        }
        state.ended = true;
      })();
      return { state, leave: () => reader?.cancel() };
    },

    async stop() {
      await running.stop();
      dev.stop(true);
      rmSync(projectsDir, { recursive: true, force: true });
    },
  };
}

export type PreviewWorld = Awaited<ReturnType<typeof startPreviewWorld>>;
