import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { createInProcessRunner } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { kernelAddress } from "../src/outflow.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { until } from "./fixtures/preview-world.ts";

/**
 * Task 1.18 (spec §5.6, §7.1): the preview proxy. A dev server on a runner port, reached through
 * Perch in both modes — `/p/{ws}/{port}/…` on the origin path mode has for itself (ADR-0197), and
 * `<port>--<slug>.<domain>` on one per port — with its HMR socket passed through and its bytes left
 * alone. What is not served, and to whom, is preview-origin.test.ts.
 *
 * The stand-in dev server behaves the way Vite does where it matters: an HTML page, a WebSocket at
 * a path it chooses with a subprotocol it names, and a redirect to its own root. That is what the
 * proxy has to survive; a real Vite would add nothing the proxy can see.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
/** Where path mode is served, which is never `base`. */
let previews = "";
let projectsDir = "";
let dev: ReturnType<typeof Bun.serve> | null = null;
let devPort = 0;
/** Servers in processes of their own, which the runner can tell apart by where they run. */
const others: { kill: () => void }[] = [];

const DOMAIN = "preview.perch.test";
const PAGE = "<!doctype html><title>dev</title><h1>hello from the dev server</h1>";
/** Longer than Bun leaves a quiet connection alone by itself, which is ten seconds and up to four more. */
const QUIET_MS = 15_000;

beforeAll(async () => {
  // A dev server: a page, an HMR socket, a redirect home.
  dev = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/hmr") {
        // Vite's client asks for the "vite-hmr" subprotocol; answer in kind or it gives up.
        if (server.upgrade(request, { data: {} })) return undefined as unknown as Response;
        return new Response("expected a websocket", { status: 426 });
      }
      if (url.pathname === "/go") {
        return new Response(null, { status: 302, headers: { location: "/landed" } });
      }
      if (url.pathname === "/slow") {
        // A first page that has to be compiled.
        server.timeout(request, 0);
        return Bun.sleep(QUIET_MS).then(() => new Response("compiled"));
      }
      if (url.pathname === "/news") {
        // An event stream with little to say, and nothing to say it with in between.
        server.timeout(request, 0);
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue("data: one\n\n");
              await Bun.sleep(QUIET_MS);
              controller.enqueue("data: two\n\n");
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/whoami") {
        return Response.json({
          host: request.headers.get("host"),
          cookie: request.headers.get("cookie"),
          authorization: request.headers.get("authorization"),
          forwardedHost: request.headers.get("x-forwarded-host"),
          forwardedProto: request.headers.get("x-forwarded-proto"),
          query: url.search,
        });
      }
      if (url.pathname === "/api/auth/session") {
        // The app's own sign-in, at the address half of them have it.
        return Response.json(
          { user: "of the app" },
          { headers: { "set-cookie": "sid=abc; Path=/" } },
        );
      }
      if (url.pathname === "/items") {
        // What a framework makes of the Host it was asked with.
        const location = `http://${request.headers.get("host")}/items/`;
        return new Response(null, { status: 307, headers: { location } });
      }
      if (url.pathname === "/framed") {
        return new Response(PAGE, {
          headers: { "content-type": "text/html", "x-frame-options": "DENY" },
        });
      }
      return new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "connected" }));
      },
      message(ws, message) {
        ws.send(`echo:${String(message)}`);
      },
    },
  });
  devPort = dev.port as number;

  // The gateway URLs come from PERCH_PUBLIC_URL, fixed at boot, so the port is chosen first.
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = reserved.port;
  reserved.stop(true);

  booted = await bootTestApp({
    PERCH_PUBLIC_URL: `http://127.0.0.1:${port}`,
    PERCH_PREVIEW_DOMAIN: DOMAIN,
  });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-preview-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 50 }));
  running = serve(booted, { port, hostname: "127.0.0.1" });
  base = running.url;
  previews = running.previewUrl ?? "";
}, 60_000);

afterAll(async () => {
  for (const one of others) one.kill();
  await running.stop();
  dev?.stop(true);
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

/** One frame from a socket, or a failure that says which socket. */
function firstFrame(socket: WebSocket, what: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: no frame`)), 10_000);
    socket.addEventListener("message", (event: MessageEvent) => {
      clearTimeout(timer);
      resolve(String(event.data));
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${what}: socket error`));
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      clearTimeout(timer);
      reject(new Error(`${what}: closed ${event.code} ${event.reason}`));
    });
  });
}

describe("the preview proxy (task 1.18)", () => {
  let ws = "";
  let slug = "";
  let cookie = "";
  let project = "";
  let shareToken = "";
  let shareId = "";

  test("a dev server on a runner port is reachable in both modes, HMR included", async () => {
    const owner = await signUp("Wren", "wren-preview@perch.test");
    cookie = owner.cookie;
    const created = (await call("/api/workspaces", cookie, {
      method: "POST",
      json: { name: "Preview Nest" },
    })) as { body: { id: string; slug: string } };
    ws = created.body.id;
    slug = created.body.slug;
    project = await readyProject(cookie, ws, "Site");

    // Path mode: a second port of the same host, no DNS needed.
    expect(new URL(previews).origin).not.toBe(new URL(base).origin);
    const pathMode = await fetch(`${previews}/p/${ws}/${devPort}/index.html`, {
      headers: { cookie },
    });
    expect(pathMode.status).toBe(200);
    expect(await pathMode.text()).toBe(PAGE);

    // Wildcard mode: the dev server's own origin, decided on the Host header.
    const hostMode = await fetch(`${base}/index.html`, {
      headers: { cookie, host: `${devPort}--${slug}.${DOMAIN}` },
    });
    expect(hostMode.status).toBe(200);
    expect(await hostMode.text()).toBe(PAGE);

    // The dev server is asked as itself, and never handed Perch's session (AGENTS.md §1.6).
    const seen = (await (
      await fetch(`${previews}/p/${ws}/${devPort}/whoami`, { headers: { cookie } })
    ).json()) as Record<string, string | null>;
    expect(seen.host).toBe(`127.0.0.1:${devPort}`);
    expect(seen.cookie).toBeNull();
    expect(seen.authorization).toBeNull();
    expect(seen.forwardedHost).toBe(new URL(previews).host);

    // A redirect to the dev server's root lands under the prefix, not on Perch's own root.
    const redirected = await fetch(`${previews}/p/${ws}/${devPort}/go`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe(`/p/${ws}/${devPort}/landed`);

    // HMR in path mode: the socket, its subprotocol, and frames both ways.
    const byPath = new WebSocket(`${previews.replace("http", "ws")}/p/${ws}/${devPort}/hmr`, {
      headers: { cookie },
      protocols: ["vite-hmr"],
    } as unknown as string[]);
    expect(await firstFrame(byPath, "path-mode hmr")).toBe('{"type":"connected"}');
    const echoed = new Promise<string>((resolve) => {
      byPath.addEventListener("message", (event: MessageEvent) => resolve(String(event.data)));
    });
    byPath.send("ping");
    expect(await echoed).toBe("echo:ping");
    byPath.close();

    // HMR in wildcard mode: the same socket through the other door.
    const byHost = new WebSocket(`${base.replace("http", "ws")}/hmr`, {
      headers: { cookie, host: `${devPort}--${slug}.${DOMAIN}` },
      protocols: ["vite-hmr"],
    } as unknown as string[]);
    expect(await firstFrame(byHost, "wildcard-mode hmr")).toBe('{"type":"connected"}');
    byHost.close();
  }, 60_000);

  test("a page that takes its time and a stream with nothing to say are not cut off", async () => {
    const byHost = { cookie, host: `${devPort}--${slug}.${DOMAIN}` };
    const answers = await Promise.all(
      [
        fetch(`${previews}/p/${ws}/${devPort}/slow`, { headers: { cookie } }),
        fetch(`${base}/slow`, { headers: byHost }),
        fetch(`${previews}/p/${ws}/${devPort}/news`, { headers: { cookie } }),
        fetch(`${base}/news`, { headers: byHost }),
      ].map(async (asked) => (await asked).text()),
    );
    expect(answers).toEqual([
      "compiled",
      "compiled",
      "data: one\n\ndata: two\n\n",
      "data: one\n\ndata: two\n\n",
    ]);
  }, 40_000);

  test("nothing is left open for a browser that has gone, however far its answer had come", async () => {
    // What is still open at the dev server, by what was asked of it.
    const open = new Map<string, number>();
    const streamed = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: one\n\n";
    const answers: Record<string, [number, string]> = {
      "/begun": [0, streamed],
      "/not-yet": [900, streamed],
      "/half": [0, "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhalf"],
    };
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => {
        const path = String(data).split(" ")[1] ?? "";
        const [after, answer] = answers[path] ?? [0, ""];
        open.set(path, 1);
        socket.on("close", () => open.set(path, 0));
        setTimeout(() => socket.write(answer), after);
      });
    });
    await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
    const { port } = server.address() as AddressInfo;
    try {
      const browsers = Object.keys(answers).map((path) => {
        const browser = connect(Number(new URL(previews).port), "127.0.0.1");
        browser.write(
          `GET /p/${ws}/${port}${path} HTTP/1.1\r\nHost: ${new URL(previews).host}\r\nCookie: ${cookie}\r\n\r\n`,
        );
        return browser;
      });
      await until("the dev server is asked", () => open.size === browsers.length);
      await Bun.sleep(300);
      for (const browser of browsers) browser.destroy();
      // Long enough for the late one to begin, for nobody.
      await Bun.sleep(1_000);
      await until("all of it is let go of", () => [...open.values()].every((one) => one === 0));
    } finally {
      server.close();
    }
  }, 40_000);

  test("the listing shows the port, and only members may open it", async () => {
    // ports.changed has to have caught up for the port to be listed.
    let ports: { port: number; url: string; configured: boolean; ticket: string }[] = [];
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const res = (await call(`/api/workspaces/${ws}/projects/${project}/previews`, cookie)) as {
        body: { ports: typeof ports };
      };
      ports = res.body.ports;
      if (ports.some((p) => p.port === devPort)) break;
      await Bun.sleep(100);
    }
    const found = ports.find((p) => p.port === devPort);
    expect(found).toBeDefined();
    // Perch answers preview hostnames on its own listener, so its port comes along.
    expect(found?.url).toBe(`http://${devPort}--${slug}.${DOMAIN}:${new URL(base).port}/`);

    // A hostname each means a ticket each: the tab hands over a newer one there while it is open.
    const renewed = await fetch(`${base}/__perch/ticket?perch_preview=${found?.ticket}`, {
      headers: { host: `${devPort}--${slug}.${DOMAIN}` },
    });
    expect(renewed.status).toBe(204);
    expect(renewed.headers.getSetCookie().join()).toStartWith(
      `perch_preview_ticket=${found?.ticket}; Path=/; HttpOnly;`,
    );

    // Signed out is not a member, and somebody else's session is not a membership either. Neither is
    // told whether there is such a workspace: it answers as one that nobody has.
    const stranger = await signUp("Stranger", "stranger-preview@perch.test");
    const says = async (address: string, host?: string) =>
      Promise.all(
        ["", stranger.cookie].map(async (as) => {
          const headers = { cookie: as, ...(host ? { host } : {}) };
          const res = await fetch(address, { headers });
          const { error } = (await res.json()) as { error: unknown };
          return { status: res.status, error };
        }),
      );
    const nobodys = await says(`${previews}/p/no-such-nest/${devPort}/`);
    expect(nobodys.map((one) => one.status)).toEqual([404, 404]);
    expect(await says(`${previews}/p/${ws}/${devPort}/`)).toEqual(nobodys);
    expect(await says(`${previews}/p/${slug}/${devPort}/`)).toEqual(nobodys);
    expect(await says(`${base}/`, `${devPort}--${slug}.${DOMAIN}`)).toEqual(nobodys);
    expect(await says(`${base}/`, `${devPort}--no-such-nest.${DOMAIN}`)).toEqual(nobodys);

    // The proxy reaches only what a runner is serving (spec §5.6) — never the database.
    const forbiddenPort = await fetch(`${previews}/p/${ws}/5432/`, { headers: { cookie } });
    expect(forbiddenPort.status).toBe(403);
  }, 30_000);

  test("an app signs people in inside its own preview, at whatever address it has for it", async () => {
    const host = `${devPort}--${slug}.${DOMAIN}`;
    // Perch has routes by these names, and on this hostname they are the app's.
    const session = await fetch(`${base}/api/auth/session`, { headers: { cookie, host } });
    expect(await session.json()).toEqual({ user: "of the app" });
    expect(session.headers.getSetCookie()).toEqual(["sid=abc; Path=/"]);
    expect(session.headers.get("perch-version")).toBeNull();

    // What it set comes back to it, with its own token; what let the viewer in does not.
    const ticket = "perch_preview_ticket=x; perch_preview_share=y";
    const seen = (await (
      await fetch(`${base}/whoami`, {
        headers: { cookie: `${cookie}; ${ticket}; sid=abc`, authorization: "Bearer app-jwt", host },
      })
    ).json()) as Record<string, string | null>;
    expect(seen).toMatchObject({ cookie: "sid=abc", authorization: "Bearer app-jwt" });
    // It is asked by a name every dev server answers to.
    expect(seen.host).toBe(`127.0.0.1:${devPort}`);
  });

  test("a whole address of the dev server's own is one on the preview", async () => {
    const redirected = async (address: string, headers: Record<string, string>) =>
      (await fetch(address, { headers, redirect: "manual" })).headers.get("location");
    const host = `${devPort}--${slug}.${DOMAIN}`;
    expect(await redirected(`${base}/items`, { cookie, host })).toBe("/items/");
    expect(await redirected(`${previews}/p/${ws}/${devPort}/items`, { cookie })).toBe(
      `/p/${ws}/${devPort}/items/`,
    );
  });

  test("behind a proxy that ends TLS, the dev server and the browser are told https", async () => {
    // From loopback, which is a proxy that is believed.
    const host = `${devPort}--${slug}.${DOMAIN}`;
    const behind = { host, "x-forwarded-proto": "https", "x-forwarded-host": host };
    const seen = await fetch(`${base}/whoami`, { headers: { cookie, ...behind } });
    expect(await seen.json()).toMatchObject({ forwardedProto: "https", forwardedHost: host });
    const { ports } = (await call(`/api/workspaces/${ws}/projects/${project}/previews`, cookie))
      .body as { ports: { port: number; ticket: string }[] };
    const ticket = ports.find((one) => one.port === devPort)?.ticket;
    const opened = await fetch(`${base}/whoami?perch_preview=${ticket}&a=1`, { headers: behind });
    // The ticket was for Perch: the dev server is asked without it, and the browser keeps it.
    expect(await opened.json()).toMatchObject({ query: "?a=1", cookie: null });
    expect(opened.headers.getSetCookie().join()).toMatch(
      /^perch_preview_ticket=[^;]+; Path=\/; HttpOnly; SameSite=None; Expires=[^;]+; Secure$/,
    );
  });

  test("a share link opens the preview for someone with no session, and no inspector", async () => {
    const created = (await call(
      `/api/workspaces/${ws}/projects/${project}/previews/${devPort}/share`,
      cookie,
      { method: "POST", json: { public: true, expires_in_hours: 2 } },
    )) as { status: number; body: { id: string; url: string; expires_at: string } };
    expect(created.status).toBe(201);
    shareId = created.body.id;
    const url = new URL(created.body.url);
    shareToken = url.searchParams.get("perch_share") ?? "";
    expect(shareToken).not.toBe("");
    expect(url.host).toBe(`${devPort}--${slug}.${DOMAIN}:${new URL(base).port}`);

    // The link, opened by a browser that has never seen Perch.
    const opened = await fetch(`${base}/?perch_share=${shareToken}`, {
      headers: { host: `${devPort}--${slug}.${DOMAIN}` },
    });
    expect(opened.status).toBe(200);
    const body = await opened.text();
    // Byte for byte what the dev server said: §5.6 — a share never carries the inspector.
    expect(body).toBe(PAGE);
    expect(body).not.toContain("perch-inspector");
    expect(body).not.toContain("data-perch-src");

    // A page that will not be framed may be by Perch, for a member; everybody else gets it as it is.
    const host = `${devPort}--${slug}.${DOMAIN}`;
    const framed = await fetch(`${base}/framed`, { headers: { cookie, host } });
    expect(framed.headers.get("x-frame-options")).toBeNull();
    expect(framed.headers.get("content-security-policy")).toBe(
      // This machine by its other name is the same Perch (ADR-0225).
      `frame-ancestors ${new URL(base).origin} http://localhost:${new URL(base).port}`,
    );
    const shared = await fetch(`${base}/framed?perch_share=${shareToken}`, { headers: { host } });
    expect(shared.headers.get("x-frame-options")).toBe("DENY");
    expect(shared.headers.get("content-security-policy")).toBeNull();
    // And the dev server is not told what let them in.
    const asked = await fetch(`${base}/whoami?a=1&perch_share=${shareToken}`, {
      headers: { host },
    });
    expect(await asked.json()).toMatchObject({ query: "?a=1", cookie: null });

    // The token becomes a cookie, so the dev server's own links keep working.
    const setCookie = opened.headers.getSetCookie().join("; ");
    expect(setCookie).toContain("perch_preview_share=");
    const followed = await fetch(`${base}/about`, {
      headers: {
        host: `${devPort}--${slug}.${DOMAIN}`,
        cookie: `perch_preview_share=${shareToken}`,
      },
    });
    expect(followed.status).toBe(200);

    // One port, not the runner: a share is not a key to everything listening.
    const elsewhere = await fetch(`${previews}/p/${ws}/${devPort + 1}/?perch_share=${shareToken}`);
    expect(elsewhere.status).toBe(403);

    // The listing carries live shares, never their tokens.
    const listed = (await call(`/api/workspaces/${ws}/projects/${project}/previews`, cookie)) as {
      body: { shares: { id: string; port: number }[] };
    };
    expect(listed.body.shares.map((s) => s.id)).toContain(shareId);
    expect(JSON.stringify(listed.body)).not.toContain(shareToken);
  }, 30_000);

  test("revoking a share closes the door", async () => {
    const revoked = await call(`/api/preview-shares/${shareId}`, cookie, { method: "DELETE" });
    expect(revoked.status).toBe(204);

    const refused = await fetch(`${base}/?perch_share=${shareToken}`, {
      headers: { host: `${devPort}--${slug}.${DOMAIN}` },
    });
    expect(refused.status).toBe(403);
    // The cookie a previous visit kept is no better than the token it came from.
    const stale = await fetch(`${base}/`, {
      headers: {
        host: `${devPort}--${slug}.${DOMAIN}`,
        cookie: `perch_preview_share=${shareToken}`,
      },
    });
    expect(stale.status).toBe(403);

    // Revoking twice is a conflict, not a second revocation.
    const again = await call(`/api/preview-shares/${shareId}`, cookie, { method: "DELETE" });
    expect(again.status).toBe(409);
  }, 30_000);

  test("a link nobody said is public is for members, who sign in to Perch first", async () => {
    const made = (await call(
      `/api/workspaces/${ws}/projects/${project}/previews/${devPort}/share`,
      cookie,
      { method: "POST", json: { path: "/about" } },
    )) as { body: { id: string; url: string; public: boolean } };
    expect(made.body.public).toBe(false);
    const token = new URL(made.body.url).searchParams.get("perch_share");
    const host = `${devPort}--${slug}.${DOMAIN}`;
    const open = (headers: Record<string, string> = {}) =>
      fetch(`${base}/about?perch_share=${token}`, {
        headers: { host, ...headers },
        redirect: "manual",
      });
    // Whoever has it is sent to Perch's own address, which is where the session is.
    const sent = await open({ "sec-fetch-mode": "navigate" });
    expect(sent.status).toBe(302);
    const at = `/api/preview-shares/${made.body.id}/open`;
    expect(sent.headers.get("location")).toBe(`${base}${at}`);
    expect(sent.headers.getSetCookie()).toEqual([]);
    expect((await open({ "sec-fetch-mode": "cors" })).status).toBe(403);

    const asks = (as: string) =>
      fetch(`${base}${at}`, { headers: { cookie: as }, redirect: "manual" });
    expect((await asks("")).headers.get("location")).toBe(
      `${base}/sign-in?redirect=${encodeURIComponent(at)}`,
    );
    const stranger = await signUp("Passer-by", "passer-by-preview@perch.test");
    expect((await asks(stranger.cookie)).status).toBe(404);
    // A member goes back to the preview, with a ticket of their own and to the page that was shared.
    const back = new URL((await asks(cookie)).headers.get("location") ?? "");
    expect([back.host, back.pathname]).toEqual([`${host}:${new URL(base).port}`, "/about"]);
    const there = await fetch(`${base}${back.pathname}${back.search}`, { headers: { host } });
    expect(there.status).toBe(200);

    // Over is over, there as well; and it is gone from the list.
    const listed = async () => {
      const res = await call(`/api/workspaces/${ws}/projects/${project}/previews`, cookie);
      return (res.body as { shares: { id: string }[] }).shares.map((one) => one.id);
    };
    expect(await listed()).toContain(made.body.id);
    await booted.db.db
      .update(schema.previewShares)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.previewShares.id, made.body.id));
    expect(await listed()).not.toContain(made.body.id);
    expect((await asks(cookie)).status).toBe(404);
    expect((await open()).status).toBe(403);
  }, 30_000);

  /** A dev server in a process of its own, started where a member of the project would start it. */
  async function floodIn(cwd: string): Promise<number> {
    mkdirSync(cwd, { recursive: true });
    const server = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures", "flood-server.ts")],
      { cwd, stdout: "pipe" },
    );
    others.push(server);
    return Number(new TextDecoder().decode((await server.stdout.getReader().read()).value));
  }

  test("a browser's connection is found in the kernel's table by its address", () => {
    for (const [address, hex] of [
      ["127.0.0.1", "0100007F"],
      ["::ffff:192.0.2.10", "0A0200C0"],
      ["::1", "00000000000000000000000001000000"],
      ["2001:db8::1", "B80D0120000000000000000001000000"],
      ["fe80::a:b:c:d", "000080FE000000000B000A000D000C00"],
    ] as const) {
      expect(kernelAddress(address), address).toBe(hex);
    }
  });

  // Bun does not say when a browser is slow, and only Linux does otherwise (src/outflow.ts).
  test.skipIf(process.platform !== "linux")(
    "a browser that takes its time leaves a large answer with the dev server",
    async () => {
      const port = await floodIn(join(projectsDir, ws, project));
      const before = process.memoryUsage().rss;
      const browser = connect(Number(new URL(previews).port), "127.0.0.1");
      browser.write(
        `GET /p/${ws}/${port}/ HTTP/1.1\r\nHost: ${new URL(previews).host}\r\nCookie: ${cookie}\r\n\r\n`,
      );
      const first = await new Promise<string>((resolve) => {
        browser.once("data", (data) => {
          browser.pause();
          resolve(String(data));
        });
      });
      expect(first).toStartWith("HTTP/1.1 200");
      await Bun.sleep(1_500);
      const handedOver = Number(await (await fetch(`http://127.0.0.1:${port}/handed-over`)).text());
      // What the system holds for the two connections, and not much of Perch's own.
      expect(handedOver).toBeLessThan(24 * 1024 * 1024);
      expect(process.memoryUsage().rss - before).toBeLessThan(80 * 1024 * 1024);
      browser.destroy();
    },
    30_000,
  );

  test("Start says who has the port, rather than show it as this project's", async () => {
    // Whose a port is, Windows does not say.
    if (process.platform === "win32") return;
    const start = async (port: number) => {
      const dir = join(projectsDir, ws, project, ".perch");
      mkdirSync(dir, { recursive: true });
      const config = { preview: { port, command: "exit 1" } };
      writeFileSync(join(dir, "project.json"), JSON.stringify(config));
      const at = `/api/workspaces/${ws}/projects/${project}`;
      expect((await call(`${at}/config/reload`, cookie, { method: "POST" })).status).toBe(200);
      const res = await call(`${at}/previews/start`, cookie, { method: "POST" });
      const { error } = res.body as { error: { message: string; details: unknown } };
      expect(res.status).toBe(409);
      expect(error.details).toMatchObject({ port, reason: "port_taken" });
      return error.message;
    };
    const listed = async () => {
      const res = await call(`/api/workspaces/${ws}/projects/${project}/previews`, cookie);
      const { ports } = res.body as { ports: { port: number; runner_id: string }[] };
      return ports.filter((one) => one.runner_id !== "").map((one) => one.port);
    };

    expect(await start(Number(new URL(base).port))).toContain("taken by Perch itself");
    const stranger = await floodIn(join(projectsDir, "elsewhere"));
    expect(await start(stranger)).toContain("taken by another program on that machine (pid ");
    const neighbour = await readyProject(cookie, ws, "Next door");
    const theirs = await floodIn(join(projectsDir, ws, neighbour));
    expect(await start(theirs)).toContain("taken by the project Next door");

    // And none of the three is in this project's list, or opens where nobody's is.
    const mine = await floodIn(join(projectsDir, ws, project));
    await until("the runner has seen them", async () => (await listed()).includes(mine));
    const ports = await listed();
    for (const one of [Number(new URL(base).port), stranger, theirs]) {
      expect(ports).not.toContain(one);
    }
    for (const [port, status] of [
      [stranger, 403],
      [Number(new URL(base).port), 403],
      [mine, 200],
    ] as const) {
      const res = await fetch(`${previews}/p/${ws}/${port}/handed-over`, { headers: { cookie } });
      expect(res.status, String(port)).toBe(status);
    }
  }, 60_000);
});
