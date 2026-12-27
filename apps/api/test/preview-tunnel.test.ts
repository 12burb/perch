import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { connectRunner } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { type TunnelTarget, tunnelRequest } from "../src/services/preview-tunnel.ts";
import { createRunner, mintRunnerToken } from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.19 (spec §5.6, §7.6 `http.open`): the preview tunnel. A laptop runner is somewhere the api
 * cannot route to, so a preview on it travels back through the WebSocket the runner opened.
 *
 * The runner here is connected exactly the way `perch runner connect` connects one — a real socket
 * to /api/runner with a real token — and it reports no `preview_host`, which is what puts the
 * request on the tunnel lane rather than the direct one. The dev server it serves is a real server
 * on a real port, with a real HMR-shaped socket.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
/** Where path-mode previews are served (ADR-0197). */
let previews = "";
let workspaceId = "";
let userId = "";
let cookie = "";
let runnerId = "";
let client: ReturnType<typeof connectRunner> | null = null;
let dev: ReturnType<typeof Bun.serve> | null = null;
let devPort = 0;
/** Event streams the dev server still has open. */
let streaming = 0;
let projectsDir = "";

function noise(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65_536) crypto.getRandomValues(out.subarray(at, at + 65_536));
  return out;
}

const BIG = noise(20 * 1024 * 1024);

/** What came of a body: how much of it, and whether it is the same. */
function sumOf(body: Uint8Array): string {
  return `${body.byteLength} ${Bun.hash(body)}`;
}

const PAGE = "<!doctype html><title>laptop</title><h1 id=app>from the laptop</h1>";

beforeAll(async () => {
  // The "laptop's" dev server: a page, an echoing socket, a redirect, and a body echo.
  dev = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/hmr") {
        if (server.upgrade(request, { data: {} })) return undefined as unknown as Response;
        return new Response("expected a websocket", { status: 426 });
      }
      if (url.pathname === "/echo") {
        return new Response(request.body, { headers: { "content-type": "text/plain" } });
      }
      if (url.pathname === "/whoami") {
        return Response.json({
          host: request.headers.get("host"),
          cookie: request.headers.get("cookie"),
          forwardedHost: request.headers.get("x-forwarded-host"),
          forwardedProto: request.headers.get("x-forwarded-proto"),
        });
      }
      if (url.pathname === "/big") return new Response(BIG);
      if (url.pathname === "/sum") {
        return request.arrayBuffer().then((body) => new Response(sumOf(new Uint8Array(body))));
      }
      if (url.pathname === "/go") {
        return new Response(null, {
          status: 302,
          headers: { location: "/landed", "set-cookie": "perch_preview_share=x; Path=/" },
        });
      }
      if (url.pathname === "/zipped") {
        const body = Bun.gzipSync(PAGE);
        return new Response(body, {
          headers: {
            "content-type": "text/plain",
            "content-encoding": "gzip",
            "content-length": String(body.byteLength),
          },
        });
      }
      if (url.pathname === "/not-yet") {
        streaming += 1;
        request.signal.addEventListener("abort", () => {
          streaming -= 1;
        });
        return new Promise<Response>(() => {});
      }
      if (url.pathname === "/events") {
        let beat: ReturnType<typeof setInterval>;
        return new Response(
          new ReadableStream({
            start(controller) {
              streaming += 1;
              beat = setInterval(() => controller.enqueue("data: tick\n\n"), 50);
            },
            cancel() {
              clearInterval(beat);
              streaming -= 1;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/bytes") {
        // Something that is not text, to prove the tunnel is not mangling bodies.
        return new Response(new Uint8Array([0, 159, 146, 150, 255, 0, 1, 2]), {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "connected" }));
      },
      message(ws, message) {
        ws.send(typeof message === "string" ? `echo:${message}` : message);
      },
    },
  });
  devPort = dev.port as number;

  // Nothing here is about liveness, so the channel gets a realistic budget: a 500 ms heartbeat
  // closes the runner's socket after three missed beats — a second and a half — which a loaded
  // machine can spend inside one of the fetches below, and with `reconnect: false` the laptop
  // never comes back. The request budget has to fit the 200 KB body this test pushes, too.
  booted = await bootTestApp(
    {},
    { runnerChannel: { heartbeatMs: 5_000, requestTimeoutMs: 20_000 } },
  );
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  previews = running.previewUrl ?? "";
  projectsDir = mkdtempSync(join(tmpdir(), "perch-tunnel-"));

  const [workspace] = await booted.db.db.select().from(schema.workspaces).limit(1);
  if (!workspace) throw new Error("setup created no workspace");
  workspaceId = workspace.id;
  const [membership] = await booted.db.db
    .select()
    .from(schema.memberships)
    .where(eq(schema.memberships.workspaceId, workspaceId))
    .limit(1);
  if (!membership) throw new Error("setup created no membership");
  userId = membership.userId;

  // A laptop: kind "local", no preview host, its own projects directory.
  const runner = await createRunner(booted.db.db, {
    workspaceId,
    kind: "local",
    name: "pending",
    ownerUserId: userId,
  });
  runnerId = runner.id;
  const { token } = await mintRunnerToken(booted.db.db, runner.id);
  client = connectRunner({
    apiUrl: base,
    token,
    name: "a laptop",
    kind: "local",
    ownerUserId: userId,
    // A laptop is behind NAT: it does not tell the api where its ports are, and the api must not
    // guess. This is what puts the request on the tunnel.
    previewHost: null,
    portsIntervalMs: 100,
    // No `reconnect: false`: a laptop that loses its socket dials again, which is what
    // `perch runner connect` does and what keeps this test from failing on a missed beat.
    handlerOptions: { projects: { root: projectsDir } },
  });
  await client.registered();

  // Sign in as the workspace's admin, which is who the preview runs as.
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: "admin@perch.test", password: "admin-passphrase-for-tests" }),
  });
  expect(res.status).toBe(200);
  cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}, 60_000);

afterAll(async () => {
  await client?.close();
  await running.stop();
  dev?.stop(true);
  rmSync(projectsDir, { recursive: true, force: true });
});

/** The registry has to have seen the port before the proxy will reach for it. */
async function untilListening(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const entry = booted.runners.get(runnerId);
    if (entry?.ports.some((p) => p.port === port)) return;
    await Bun.sleep(100);
  }
  throw new Error(`the runner never reported port ${port}`);
}

describe("the preview tunnel (task 1.19)", () => {
  test("the laptop is on the tunnel lane, not the direct one", async () => {
    const entry = booted.runners.get(runnerId);
    expect(entry?.link.info.kind).toBe("local");
    // Nothing to route to: the api has no address for this runner's ports.
    expect(entry?.link.info.preview_host).toBeUndefined();
    const reach = booted.previews.reach(workspaceId, devPort, userId);
    expect(reach.kind).toBe("tunnel");
    expect(reach.runnerId).toBe(runnerId);
  }, 30_000);

  test("a page, a body, and bytes all come back through the runner's own socket", async () => {
    await untilListening(devPort);
    const page = await fetch(`${previews}/p/${workspaceId}/${devPort}/index.html`, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toBe(PAGE);

    // A request body crosses the tunnel in order and comes back unchanged.
    const echoed = await fetch(`${previews}/p/${workspaceId}/${devPort}/echo`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain" },
      body: "a".repeat(200_000),
    });
    expect(echoed.status).toBe(200);
    expect((await echoed.text()).length).toBe(200_000);

    // A body that is not text survives too: the frames carry bytes, not strings.
    const bytes = await fetch(`${previews}/p/${workspaceId}/${devPort}/bytes`, {
      headers: { cookie },
    });
    expect([...new Uint8Array(await bytes.arrayBuffer())]).toEqual([
      0, 159, 146, 150, 255, 0, 1, 2,
    ]);

    // The dev server is asked as itself, and never handed Perch's session (AGENTS.md §1.6).
    const seen = (await (
      await fetch(`${previews}/p/${workspaceId}/${devPort}/whoami`, { headers: { cookie } })
    ).json()) as Record<string, string | null>;
    expect(seen.host).toBe(`127.0.0.1:${devPort}`);
    expect(seen.cookie).toBeNull();
  }, 60_000);

  test("a compressed page arrives readable, and leaving a stream closes it on the laptop", async () => {
    await untilListening(devPort);
    const zipped = await fetch(`${previews}/p/${workspaceId}/${devPort}/zipped`, {
      headers: { cookie },
    });
    expect(zipped.headers.get("content-encoding")).toBeNull();
    expect(await zipped.text()).toBe(PAGE);

    const leaving = new AbortController();
    const events = await fetch(`${previews}/p/${workspaceId}/${devPort}/events`, {
      headers: { cookie },
      signal: leaving.signal,
    });
    const reader = events.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toContain("tick");
    expect(streaming).toBe(1);
    leaving.abort();
    const deadline = Date.now() + 5_000;
    while (streaming > 0 && Date.now() < deadline) await Bun.sleep(25);
    expect(streaming).toBe(0);
  }, 30_000);

  test("and so does leaving before the laptop's dev server has answered", async () => {
    await untilListening(devPort);
    const leaving = new AbortController();
    const asked = fetch(`${previews}/p/${workspaceId}/${devPort}/not-yet`, {
      headers: { cookie },
      signal: leaving.signal,
    }).catch(() => "left");
    const until = async (count: number) => {
      const deadline = Date.now() + 5_000;
      while (streaming !== count && Date.now() < deadline) await Bun.sleep(25);
      expect(streaming).toBe(count);
    };
    await until(1);
    leaving.abort();
    expect(await asked).toBe("left");
    await until(0);
  }, 30_000);

  test("a redirect and its cookies are kept to the preview, as on the direct lane", async () => {
    await untilListening(devPort);
    const moved = await fetch(`${previews}/p/${workspaceId}/${devPort}/go`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(moved.status).toBe(302);
    expect(moved.headers.get("location")).toBe(`/p/${workspaceId}/${devPort}/landed`);
    expect(moved.headers.getSetCookie()).toEqual([]);
  }, 30_000);

  test("HMR: the socket is relayed frame for frame through the same connection", async () => {
    await untilListening(devPort);
    const socket = new WebSocket(
      `${previews.replace("http", "ws")}/p/${workspaceId}/${devPort}/hmr`,
      {
        headers: { cookie },
        protocols: ["vite-hmr"],
      } as unknown as string[],
    );
    const frames: string[] = [];
    const first = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no frame arrived")), 15_000);
      socket.addEventListener("message", (event: MessageEvent) => {
        frames.push(String(event.data));
        if (frames.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("the tunnelled socket failed"));
      });
      socket.addEventListener("open", () => socket.send("ping"));
    });
    await first;
    expect(frames[0]).toBe('{"type":"connected"}');
    expect(frames[1]).toBe("echo:ping");
    socket.close();
  }, 60_000);

  test("what the browser says as soon as the socket is open arrives, all of it and in order", async () => {
    await untilListening(devPort);
    const address = `${previews.replace("http", "ws")}/p/${workspaceId}/${devPort}/hmr`;
    // Every socket is a race anew between the first words and the laptop's own connection.
    for (let round = 0; round < 5; round += 1) {
      const socket = new WebSocket(address, { headers: { cookie } } as unknown as string[]);
      socket.binaryType = "arraybuffer";
      const heard: string[] = [];
      const all = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`only heard ${heard}`)), 10_000);
        socket.addEventListener("message", ({ data }: MessageEvent) => {
          heard.push(typeof data === "string" ? data : `${new Uint8Array(data as ArrayBuffer)}`);
          if (heard.length < 12) return;
          clearTimeout(timer);
          resolve();
        });
      });
      await new Promise((up) => socket.addEventListener("open", up));
      for (let i = 0; i < 10; i += 1) {
        socket.send(`m${i}`);
        await Bun.sleep(1);
      }
      socket.send(new Uint8Array([0, 159, 255]));
      await all;
      expect(heard).toEqual([
        '{"type":"connected"}',
        ...Array.from({ length: 10 }, (_, i) => `echo:m${i}`),
        "0,159,255",
      ]);
      socket.close();
    }
  }, 60_000);

  test("a large upload arrives whole, and so does a large answer", async () => {
    await untilListening(devPort);
    const body = noise(40 * 1024 * 1024);
    const answer = await fetch(`${previews}/p/${workspaceId}/${devPort}/sum`, {
      method: "POST",
      headers: { cookie },
      body,
    });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(sumOf(body));
    const big = await fetch(`${previews}/p/${workspaceId}/${devPort}/big`, { headers: { cookie } });
    expect(sumOf(new Uint8Array(await big.arrayBuffer()))).toBe(sumOf(BIG));
  }, 60_000);

  test("with a runner from before either side acknowledged anything, it does as well", async () => {
    await untilListening(devPort);
    const link = booted.runners.get(runnerId)?.link as TunnelTarget["link"];
    const older = {
      ...link,
      // It takes no notice of what it does not know, and says nothing of it in its answer.
      call: (method: string, params: object, options?: object) =>
        link.call(
          method as "http.open",
          { ...params, window: undefined } as Parameters<typeof link.call<"http.open">>[1],
          options,
        ),
    } as TunnelTarget["link"];
    const address = { proto: "http", host: "perch.test" } as const;
    const target = { link: older, port: devPort, workspaceId, userId, address };
    const body = noise(40 * 1024 * 1024);
    const sent = new Request("https://perch.test/", { method: "POST", body });
    const summed = await tunnelRequest(target, sent, "/sum");
    expect(await summed.text()).toBe(sumOf(body));
    const big = await tunnelRequest(target, new Request("https://perch.test/"), "/big");
    expect(sumOf(new Uint8Array(await big.arrayBuffer()))).toBe(sumOf(BIG));
  }, 60_000);

  test("and has as long as it takes: the limit counts from the last of it", async () => {
    await untilListening(devPort);
    const link = booted.runners.get(runnerId)?.link as TunnelTarget["link"];
    const address = { proto: "https", host: "perch.test" } as const;
    const target = { link, port: devPort, workspaceId, userId, address };
    const slow = (pieces: number) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let sent = 0; sent < pieces; sent += 1) {
            controller.enqueue(new Uint8Array(1_000));
            await Bun.sleep(200);
          }
          controller.close();
        },
      });
    const post = (path: string, body: ReadableStream<Uint8Array>) =>
      tunnelRequest(target, new Request("https://perch.test/", { method: "POST", body }), path, {
        timeoutMs: 1_000,
      });
    const answered = await post("/sum", slow(10));
    expect(await answered.text()).toBe(sumOf(new Uint8Array(10_000)));
    // A dev server that has it all and says nothing is another matter.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const waited = tunnelRequest(
        { ...target, port: silent.port },
        new Request("https://perch.test/"),
        "/",
        { timeoutMs: 500 },
      );
      await expect(waited).rejects.toThrow("did not answer in time");
    } finally {
      silent.stop(true);
    }
  }, 60_000);

  test("behind a proxy that ends TLS the laptop is told so, once", async () => {
    await untilListening(devPort);
    const seen = await fetch(`${previews}/p/${workspaceId}/${devPort}/whoami`, {
      headers: {
        cookie: `${cookie}; sid=abc`,
        "x-forwarded-proto": "https",
        "x-forwarded-host": "perch.example.com:8443",
      },
    });
    expect(await seen.json()).toEqual({
      host: `127.0.0.1:${devPort}`,
      // And has its own cookie back, and none of Perch's.
      cookie: "sid=abc",
      forwardedHost: "perch.example.com:8443",
      forwardedProto: "https",
    });
  }, 30_000);

  // Bun does not say when a browser is slow, and only Linux does otherwise (src/outflow.ts).
  test.skipIf(process.platform !== "linux")(
    "a browser that takes its time leaves a large answer on the laptop",
    async () => {
      // Where a project of the workspace would have it: the laptop looks at whose a port is.
      const cwd = join(projectsDir, workspaceId, crypto.randomUUID());
      mkdirSync(cwd, { recursive: true });
      const flood = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures", "flood-server.ts")],
        { cwd, stdout: "pipe" },
      );
      try {
        const said = await flood.stdout.getReader().read();
        const port = Number(new TextDecoder().decode(said.value));
        await untilListening(port);
        const { port: listener, host } = new URL(previews);
        const browser = connect(Number(listener), "127.0.0.1");
        browser.write(
          `GET /p/${workspaceId}/${port}/ HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n\r\n`,
        );
        const first = await new Promise<string>((resolve) => {
          browser.once("data", (data) => {
            browser.pause();
            resolve(String(data));
          });
        });
        expect(first).toStartWith("HTTP/1.1 200");
        await Bun.sleep(1_500);
        const handedOver = await (await fetch(`http://127.0.0.1:${port}/handed-over`)).text();
        expect(Number(handedOver)).toBeLessThan(24 * 1024 * 1024);
        browser.destroy();
      } finally {
        flood.kill();
      }
    },
    60_000,
  );

  test("somebody else's laptop is not there for another member, and says so", async () => {
    await untilListening(devPort);
    const signedUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: "robin-tunnel@perch.test",
        password: "correct horse battery staple",
      }),
    });
    const theirs = signedUp.headers
      .getSetCookie()
      .map((one) => one.split(";")[0])
      .join("; ");
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie: theirs } })).json()) as {
      id: string;
    };
    await booted.db.db
      .insert(schema.memberships)
      .values({ workspaceId, userId: me.id, role: "member" });
    const answer = await fetch(`${previews}/p/${workspaceId}/${devPort}/`, {
      headers: { cookie: theirs },
    });
    expect(answer.status).toBe(409);
    const { error } = (await answer.json()) as { error: { message: string } };
    expect(error.message).toContain("no runner online");
  }, 30_000);

  test("a port the laptop is not serving fails as a preview, not as a hang", async () => {
    // Port 1 needs root to bind, so nothing of the laptop's is on it.
    const answer = await fetch(`${previews}/p/${workspaceId}/1/`, { headers: { cookie } });
    expect([409, 502]).toContain(answer.status);
    const body = (await answer.json()) as { error: { code: string } };
    expect(["conflict", "upstream_failed"]).toContain(body.error.code);
  }, 30_000);
});
