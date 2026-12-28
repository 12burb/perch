/**
 * The front door of the hosted Perch demo.
 *
 * Nothing of Perch is served, or even started, until a visitor has typed the access code. The code
 * is the DEMO_CODE environment variable; it is checked here, on the server, and never sent to a
 * page. Everything after that is the real Perch, one process behind this one on the loopback
 * interface, reached as a shared demo account that this gate signs in: visitors never see its
 * password, and there is no account of theirs to make.
 *
 * Perch runs as another user with an environment of its own, so a terminal opened in the demo sees
 * neither the code nor anything the host gave this process.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, constants, mkdtempSync } from "node:fs";
import type { ServerWebSocket, Subprocess } from "bun";
import { startModel } from "./model.ts";
import { codePage, pausedPage, setupPage, startingPage } from "./pages.ts";

const PORT = Number(process.env.PORT ?? 80);
const PERCH_PORT = Number(process.env.DEMO_PERCH_PORT ?? 3999);
const MODEL_PORT = Number(process.env.DEMO_MODEL_PORT ?? 3998);
const PERCH = `127.0.0.1:${PERCH_PORT}`;
const PREVIEW_PORT = Number(process.env.DEMO_PREVIEW_PORT ?? 3997);
const PREVIEWS = `127.0.0.1:${PREVIEW_PORT}`;
const BOOT = process.env.DEMO_BOOT ?? `${import.meta.dir}/boot.ts`;
const COOKIE = "perch_demo";
/** The host may run this container more than once, or replace it, and each copy is a workspace of
 * its own. A page remembers which copy it came from, so that a tab left behind reloads. */
const COPY_COOKIE = "perch_demo_copy";
/** Lets a previewed page load what is under /p/, and nothing else: see `isolate`. */
const PREVIEW_COOKIE = "perch_demo_preview";
const COPY = randomBytes(8).toString("hex");
const PASS_MS = 12 * 60 * 60_000;
const MIN_CODE = 8;

/** A tab nobody touches must not keep the instance, and the plan's free hours, running. */
const IDLE_MS = Number(process.env.DEMO_IDLE_MINUTES ?? 10) * 60_000;

const code = (process.env.DEMO_CODE ?? "").trim();
delete process.env.DEMO_CODE;
const usable = code.length >= MIN_CODE;
const digest = (text: string) => createHash("sha256").update(text).digest();
const key = digest(`perch-demo\n${code}`);

// ---------------------------------------------------------------------------------------------
// The pass: a signed expiry. Changing the code changes the key, so every older pass stops working.

const sign = (expires: string) => createHmac("sha256", key).update(expires).digest("base64url");

function newPass(kind = ""): string {
  const expires = String(Date.now() + PASS_MS);
  return `${expires}.${sign(kind + expires)}`;
}

function holdsPass(request: Request, name = COOKIE, kind = ""): boolean {
  if (!usable) return false;
  const raw = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(request.headers.get("cookie") ?? "");
  const [expires, mac] = (raw?.[1] ?? "").split(".");
  if (!expires || !mac || !(Number(expires) > Date.now())) return false;
  const want = Buffer.from(sign(kind + expires));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ---------------------------------------------------------------------------------------------
// Wrong guesses: a few per address, and a cap on all of them together.

const WINDOW_MS = 10 * 60_000;
const PER_ADDRESS = 5;
const TOGETHER = 40;
let misses: { at: number; from: string }[] = [];

function locked(from: string): boolean {
  const since = Date.now() - WINDOW_MS;
  misses = misses.filter((one) => one.at > since);
  return (
    misses.length >= TOGETHER || misses.filter((one) => one.from === from).length >= PER_ADDRESS
  );
}

/** Set by the host in front of us; on Vercel a visitor cannot choose it. */
const addressOf = (request: Request) =>
  request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for") ?? "unknown";

// ---------------------------------------------------------------------------------------------
// Answers

function dress(headers: Headers): Headers {
  headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  headers.set("referrer-policy", "same-origin");
  return headers;
}

function html(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: dress(
      new Headers({
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
          "connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        ...extra,
      }),
    ),
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: dress(
      new Headers({ "content-type": "application/json", "cache-control": "no-store" }),
    ),
  });
}

/** What a tab from another copy, or from before a pause, is told; client.js reloads on the header. */
function reload(error: string): Response {
  const answer = json({ error }, 503);
  answer.headers.set("x-demo", "reload");
  return answer;
}

const copyOf = (request: Request) =>
  new RegExp(`(?:^|;\\s*)${COPY_COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];

const isPage = (request: Request) =>
  request.method === "GET" && (request.headers.get("accept") ?? "").includes("text/html");

// ---------------------------------------------------------------------------------------------
// Perch itself, started by the first visitor with a pass

const EMAIL = "demo@perch.example";
/** Everybody is this one account, so nobody may change how it signs in, or end it. */
const ACCOUNT =
  /^\/api\/auth\/(change-|set-|reset-|request-password|forget-|delete-|update-session|revoke-|passkey\/|sign-|link-|unlink-|two-factor)/;
type Perch = { origin: string; cookie: string; password: string };
let child: Subprocess | null = null;
let starting: Promise<Perch> | null = null;
let perch: Perch | null = null;
let failedAt = 0;

/** The address Perch believes it is at: the one the first visitor used. */
function originOf(request: Request): string {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "";
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) throw new Error("no usable host");
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? "http";
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

function start(request: Request): Promise<Perch> {
  starting ??= launch(originOf(request))
    .then((up) => {
      perch = up;
      touched = Date.now();
      return up;
    })
    .catch((error: unknown) => {
      console.error("demo: Perch did not start:", error instanceof Error ? error.message : error);
      failedAt = Date.now();
      child?.kill();
      child = null;
      starting = null;
      throw error;
    });
  return starting;
}

/** As the image's `bun` user where this container may change user, else as whoever this is. */
function runAs(): { prefix: string[]; home: string } {
  const prefix = ["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "--"];
  if (process.getuid?.() === 0 && Bun.spawnSync([...prefix, "true"]).exitCode === 0)
    return { prefix, home: "/home/bun" };
  if (process.getuid?.() === 0)
    console.warn("demo: this container cannot change user, so Perch runs as this one");
  try {
    accessSync("/home/bun", constants.W_OK);
    return { prefix: [], home: "/home/bun" };
  } catch {
    return { prefix: [], home: mkdtempSync("/tmp/perch-") };
  }
}

async function launch(origin: string): Promise<Perch> {
  const email = EMAIL;
  const password = randomBytes(24).toString("base64url");
  const began = Date.now();
  const { prefix, home } = runAs();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    // Read by boot.ts. The runner blanks every PERCH_* variable for whatever it starts, so none of
    // these reach a terminal or an agent.
    PERCH_DEMO_ORIGIN: origin,
    PERCH_DEMO_EMAIL: email,
    PERCH_DEMO_PASSWORD: password,
    PERCH_DEMO_PORT: String(PERCH_PORT),
    PERCH_DEMO_PREVIEW_PORT: String(PREVIEW_PORT),
    PERCH_DEMO_PREVIEW_URL: previewOrigin(origin),
    PERCH_DEMO_DATA: process.env.DEMO_DATA_DIR ?? `${home}/demo`,
    PERCH_DEMO_MODEL: `http://127.0.0.1:${MODEL_PORT}/v1`,
  };
  const spawned = Bun.spawn([...prefix, process.execPath, BOOT], {
    env,
    cwd: process.env.DEMO_APP_DIR ?? "/app",
    stdout: "pipe",
    stderr: "inherit",
  });
  child = spawned;
  void spawned.exited.then((exit) => {
    if (child !== spawned) return;
    console.error(`demo: Perch ended (${exit})`);
    child = null;
    perch = null;
    starting = null;
  });
  await ready(spawned);
  const cookie = await signIn(origin, email, password);
  console.log(`demo: Perch is up after ${Date.now() - began} ms`);
  return { origin, cookie, password };
}

/** boot.ts says one line once the sample workspace is in place; the rest of stdout is its log. */
async function ready(from: Subprocess<"ignore", "pipe", "inherit">): Promise<void> {
  const reader = from.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("perch-demo: ready")) {
    const { done, value } = await reader.read();
    if (done) throw new Error("it ended before it was ready");
    const text = decoder.decode(value, { stream: true });
    process.stdout.write(text);
    seen = (seen + text).slice(-4_000);
  }
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      process.stdout.write(value);
    }
  })();
}

async function signIn(origin: string, email: string, password: string): Promise<string> {
  const response = await fetch(`http://${PERCH}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", host: new URL(origin).host, origin },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(`signing in answered ${response.status}`);
  return response.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .join("; ");
}

/** A session can still end inside Perch; the next request then has a new one. */
let renewing = false;
function renew(up: Perch): void {
  if (renewing) return;
  renewing = true;
  signIn(up.origin, EMAIL, up.password)
    .then((cookie) => {
      up.cookie = cookie;
    })
    .catch(() => {})
    .finally(() => setTimeout(() => (renewing = false), 5_000).unref());
}

// ---------------------------------------------------------------------------------------------
// The proxy

/**
 * Perch keeps previews on an origin of their own (ADR-0197), because a previewed page is somebody's
 * program and must not have the viewer's Perch. The host gives this demo one address, so the gate
 * keeps the two apart another way: it answers for Perch's preview listener under /p/, and tells the
 * browser to run every page from there in a sandbox without an origin (`isolate`). Perch is given a
 * preview address of its own that nobody can open, and `readdress` writes the demo's in its place.
 */
function previewOrigin(origin: string): string {
  const { protocol, hostname } = new URL(origin);
  return `${protocol}//${hostname}:7373`;
}
const isPreview = (pathname: string) => pathname.startsWith("/p/");
const readdress = (text: string, up: Perch, here: string) =>
  text.replaceAll(previewOrigin(up.origin), here);

/** No `allow-same-origin`: such a page can neither read Perch nor send the visitor's pass to it. */
function isolate(headers: Headers): void {
  headers.append(
    "content-security-policy",
    "sandbox allow-scripts allow-forms allow-popups allow-modals",
  );
}

/** Headers that are about the hop from the visitor to here, or that only the host may read. */
function forwarded(request: Request, up: Perch, preview: boolean): Headers {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (
      /^(x-vercel-|x-forwarded-|x-real-ip$|forwarded$|cookie$|authorization$|connection$|upgrade$|sec-websocket-)/.test(
        name,
      )
    )
      headers.delete(name);
  }
  const origin = preview ? previewOrigin(up.origin) : up.origin;
  const host = new URL(origin).host;
  headers.set("host", host);
  headers.set("cookie", up.cookie);
  headers.set("accept-encoding", "identity");
  // The browser's own origin check happened at the gate's cookie (SameSite=Lax) and here.
  if (headers.has("origin")) headers.set("origin", origin);
  return headers;
}

/** A write or a socket from another site's page never gets the demo account's session. */
function fromElsewhere(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none" && !isPage(request)) return true;
  const origin = request.headers.get("origin");
  return origin !== null && origin !== originOf(request);
}

/** What a sandboxed preview asks for comes from no origin at all, or from the address bar. */
function mayPreview(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== "null" && origin !== originOf(request)) return false;
  return holdsPass(request) || holdsPass(request, PREVIEW_COOKIE, "preview ");
}

/** First in the page, so that it is in place before Perch's own scripts run. */
const INJECT = '<head><script src="/__demo/client.js"></script>';

async function proxy(request: Request, url: URL, up: Perch): Promise<Response> {
  const preview = isPreview(url.pathname);
  const upstream = await fetch(`http://${preview ? PREVIEWS : PERCH}${url.pathname}${url.search}`, {
    method: request.method,
    headers: forwarded(request, up, preview),
    body: request.body,
    redirect: "manual",
  });
  const headers = dress(new Headers(upstream.headers));
  headers.delete("set-cookie");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  // Nothing behind the code may be kept by a cache in front of it, only by the visitor's browser.
  const cache = headers.get("cache-control") ?? "";
  const hashed = url.pathname.startsWith("/assets/") && upstream.status === 200;
  headers.set(
    "cache-control",
    hashed ? "private, max-age=86400" : /no-store/.test(cache) ? "no-store" : "private, no-cache",
  );
  for (const name of ["cdn-cache-control", "vercel-cdn-cache-control", "expires"])
    headers.delete(name);
  const here = originOf(request);
  if (preview) {
    isolate(headers);
    const to = headers.get("location");
    if (to) headers.set("location", readdress(to, up, here));
    return new Response(upstream.body, { status: upstream.status, headers });
  }
  if (upstream.status === 401) renew(up);
  const type = headers.get("content-type") ?? "";
  if (/^application\/json/.test(type)) {
    headers.delete("content-length");
    return new Response(readdress(await upstream.text(), up, here) || null, {
      status: upstream.status,
      headers,
    });
  }
  const isApp = /^text\/html/.test(type);
  if (!isApp) return new Response(upstream.body, { status: upstream.status, headers });
  headers.delete("content-length");
  headers.delete("etag");
  const body = (await upstream.text()).replace("<head>", INJECT);
  const secure = here.startsWith("https:") ? "; Secure" : "";
  headers.set("set-cookie", `${COPY_COOKIE}=${COPY}; Path=/; HttpOnly; SameSite=Lax${secure}`);
  return new Response(body, { status: upstream.status, headers });
}

type Link = {
  upstream: WebSocket | null;
  waiting: (string | Uint8Array)[];
  path: string;
  headers: Record<string, string>;
  /** Text from Perch with the demo's own address in it. */
  text: (message: string) => string;
  host: string;
};
const links = new Set<ServerWebSocket<Link>>();

let touched = Date.now();
const asleep = () => Date.now() - touched > IDLE_MS + 60_000;
setInterval(() => {
  if (links.size > 0 && asleep()) for (const link of links) link.close(4000, "demo paused");
}, 30_000).unref();

// ---------------------------------------------------------------------------------------------

async function enter(request: Request): Promise<Response> {
  const from = addressOf(request);
  if (locked(from)) return html(codePage("Too many wrong codes. Try again in ten minutes."), 429);
  const form = await request.formData().catch(() => null);
  const typed = String(form?.get("code") ?? "").trim();
  if (!typed || !timingSafeEqual(digest(typed), digest(code))) {
    misses.push({ at: Date.now(), from });
    return html(codePage("That code isn't right."), 401);
  }
  const secure = originOf(request).startsWith("https:") ? "; Secure" : "";
  touched = Date.now();
  const headers = dress(new Headers({ location: "/", "cache-control": "no-store" }));
  const kept = `HttpOnly; Max-Age=${PASS_MS / 1000}${secure}`;
  headers.append("set-cookie", `${COOKIE}=${newPass()}; Path=/; SameSite=Lax; ${kept}`);
  // A page without an origin sends no Lax cookie, and a browser takes SameSite=None over https only.
  const site = secure ? "None" : "Lax";
  headers.append(
    "set-cookie",
    `${PREVIEW_COOKIE}=${newPass("preview ")}; Path=/p/; SameSite=${site}; ${kept}`,
  );
  return new Response(null, { status: 303, headers });
}

const clientScript = await Bun.file(`${import.meta.dir}/client.js`).text();
startModel(MODEL_PORT);

Bun.serve<Link>({
  port: PORT,
  hostname: "0.0.0.0",
  idleTimeout: 120,
  maxRequestBodySize: 8 * 1024 * 1024,
  async fetch(request, server) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: dress(new Headers({ "content-type": "text/plain" })),
      });
    }
    if (!usable)
      return isPage(request)
        ? html(setupPage(MIN_CODE), 503)
        : json({ error: "demo_not_set_up" }, 503);
    if (pathname === "/__demo/enter" && request.method === "POST") {
      return fromElsewhere(request) ? json({ error: "cross_origin" }, 403) : enter(request);
    }
    const preview = isPreview(pathname);
    if (preview ? !mayPreview(request) : !holdsPass(request))
      return isPage(request) ? html(codePage(), 401) : json({ error: "demo_code_required" }, 401);
    if (!preview && fromElsewhere(request)) return json({ error: "cross_origin" }, 403);

    if (pathname === "/__demo/client.js") {
      const script = clientScript.replace("__IDLE_MS__", String(IDLE_MS));
      return new Response(script, {
        headers: dress(
          new Headers({ "content-type": "text/javascript", "cache-control": "private, no-cache" }),
        ),
      });
    }
    if (pathname === "/__demo/alive") {
      touched = Date.now();
      return json({ ok: true });
    }
    if (pathname === "/__demo/paused") return html(pausedPage());
    // Signing out of the shared account would sign everybody out: it hands the pass back instead.
    if (pathname === "/__demo/leave" || pathname === "/api/auth/sign-out") {
      const gone = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
      const answer =
        pathname === "/__demo/leave"
          ? new Response(null, { status: 303, headers: dress(new Headers({ location: "/" })) })
          : json({ success: true });
      answer.headers.append("set-cookie", gone);
      answer.headers.append("set-cookie", `${PREVIEW_COOKIE}=; Path=/p/; HttpOnly; Max-Age=0`);
      return answer;
    }
    if (ACCOUNT.test(pathname) && request.method !== "GET")
      return json({ code: "DEMO", message: "The demo's shared account can't be changed." }, 403);
    if (pathname === "/__demo/ready") {
      if (failedAt && Date.now() - failedAt < 5_000) return json({ ready: false, failed: true });
      const up = await Promise.race([
        start(request).then(
          () => true,
          () => false,
        ),
        Bun.sleep(20_000).then(() => false),
      ]);
      return json({ ready: up });
    }
    if (!perch) {
      if (!isPage(request)) return reload("demo_starting");
      void start(request).catch(() => {});
      return html(startingPage());
    }
    // Opening a page is somebody being there; a forgotten tab's polling is not.
    if (isPage(request)) touched = Date.now();
    else if (asleep()) return reload("demo_paused");
    else if ((copyOf(request) ?? COPY) !== COPY) return reload("demo_replaced");

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const headers = Object.fromEntries(forwarded(request, perch, preview));
      const up = perch;
      const here = originOf(request);
      const data: Link = {
        upstream: null,
        waiting: [],
        path: `${pathname}${url.search}`,
        headers,
        text: preview ? (message) => message : (message) => readdress(message, up, here),
        host: preview ? PREVIEWS : PERCH,
      };
      const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
      if (
        server.upgrade(request, {
          data,
          ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}),
        })
      )
        return;
      return json({ error: "expected_websocket" }, 400);
    }
    server.timeout(request, 0);
    return proxy(request, url, perch).catch((error: unknown) => {
      console.error(
        `demo: ${request.method} ${pathname}:`,
        error instanceof Error ? error.message : error,
      );
      return json({ error: "demo_unavailable" }, 502);
    });
  },
  websocket: {
    idleTimeout: 240,
    maxPayloadLength: 8 * 1024 * 1024,
    open(socket) {
      links.add(socket);
      const { path, headers, host, text } = socket.data;
      const upstream = new WebSocket(`ws://${host}${path}`, { headers });
      upstream.binaryType = "arraybuffer";
      socket.data.upstream = upstream;
      upstream.addEventListener("open", () => {
        for (const one of socket.data.waiting.splice(0)) upstream.send(one);
      });
      upstream.addEventListener("message", (event) => {
        if (typeof event.data === "string") socket.send(text(event.data));
        else socket.send(new Uint8Array(event.data as ArrayBuffer));
      });
      upstream.addEventListener("close", (event) => {
        const { code } = event;
        socket.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 1011, event.reason);
      });
    },
    message(socket, message) {
      const { upstream, waiting } = socket.data;
      const frame = typeof message === "string" ? message : new Uint8Array(message);
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(frame);
      else waiting.push(frame);
    },
    close(socket) {
      links.delete(socket);
      socket.data.upstream?.close();
    },
  },
});
console.log(
  `demo: listening on ${PORT}${usable ? "" : " (DEMO_CODE is missing or too short, so it stays shut)"}`,
);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    child?.kill();
    setTimeout(() => process.exit(0), 3_000).unref();
    void (child?.exited ?? Promise.resolve()).then(() => process.exit(0));
  });
}
