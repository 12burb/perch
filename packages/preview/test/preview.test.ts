import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Server } from "node:net";
import { deflateRawSync, deflateSync } from "node:zlib";
import {
  ask,
  confineCookie,
  downstreamHeaders,
  downstreamResponse,
  framableBy,
  hashShareToken,
  mintShareToken,
  PreviewFailed,
  parsePreviewHost,
  parsePreviewPath,
  parsePreviewRequest,
  previewUrl,
  proxyRequest,
  rewriteLocation,
  SHARE_QUERY,
  type ShareRecord,
  shareAllows,
  shareUrl,
  socketHeaders,
  upstreamHeaders,
  upstreamRequest,
  upstreamWebSocketUrl,
  withoutPerchQuery,
} from "../src/index.ts";

/**
 * Task 1.18 (spec §5.6, §7.1): where a preview lives, what the proxy passes through, and what a
 * share link is allowed to open.
 */

const DOMAIN = "preview.perch.test";
const MB = 1024 * 1024;

/** A dev server that says exactly this, byte for byte, and hangs up. */
function saying(answers: Record<string, string>) {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, asked) {
        const path = asked.toString().split(" ")[1] ?? "";
        socket.write(answers[path] ?? "");
        socket.flush();
        setTimeout(() => socket.end(), 50);
      },
    },
  });
  return { port: server.port, stop: () => server.stop(true) };
}

describe("where a preview lives", () => {
  test("wildcard mode reads the port and the workspace off the hostname", () => {
    expect(parsePreviewHost(`5173--nest.${DOMAIN}`, DOMAIN, "/src/App.tsx")).toEqual({
      workspace: "nest",
      port: 5173,
      path: "/src/App.tsx",
      mode: "host",
    });
    // A Host header carries the port when it is not the scheme's default.
    expect(parsePreviewHost(`3000--nest.${DOMAIN}:8443`, DOMAIN)?.port).toBe(3000);
    // A slug may contain a single dash; the double dash is what splits.
    expect(parsePreviewHost(`8080--my-nest.${DOMAIN}`, DOMAIN)?.workspace).toBe("my-nest");
    expect(parsePreviewHost(`5173--NEST.${DOMAIN.toUpperCase()}`, DOMAIN)?.workspace).toBe("nest");
  });

  test("anything that is not a preview hostname is not one", () => {
    expect(parsePreviewHost(`perch.test`, DOMAIN)).toBeNull();
    expect(parsePreviewHost(`nest.${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parsePreviewHost(`0--nest.${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parsePreviewHost(`99999--nest.${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parsePreviewHost(`5173--.${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parsePreviewHost(`x5173--nest.${DOMAIN}`, DOMAIN)).toBeNull();
    // A lookalike domain is not the domain.
    expect(parsePreviewHost(`5173--nest.evil-${DOMAIN}`, DOMAIN)).toBeNull();
    // No preview domain configured means no wildcard mode at all.
    expect(parsePreviewHost(`5173--nest.${DOMAIN}`, undefined)).toBeNull();
  });

  test("path mode keeps the prefix so a redirect can be moved onto it", () => {
    expect(parsePreviewPath("/p/ws-1/5173/src/App.tsx", "?raw")).toEqual({
      workspace: "ws-1",
      port: 5173,
      path: "/src/App.tsx?raw",
      mode: "path",
      prefix: "/p/ws-1/5173",
    });
    expect(parsePreviewPath("/p/ws-1/5173")?.path).toBe("/");
    expect(parsePreviewPath("/p/ws-1/5173/")?.path).toBe("/");
    expect(parsePreviewPath("/api/health")).toBeNull();
    expect(parsePreviewPath("/p/ws-1")).toBeNull();
    expect(parsePreviewPath("/p/ws-1/not-a-port/")).toBeNull();
  });

  test("one call handles whichever mode the request arrived in", () => {
    const hosted = parsePreviewRequest(
      new URL(`https://5173--nest.${DOMAIN}/index.html`),
      `5173--nest.${DOMAIN}`,
      DOMAIN,
    );
    expect(hosted?.mode).toBe("host");
    const pathed = parsePreviewRequest(
      new URL("https://perch.test/p/ws-1/5173/index.html"),
      "perch.test",
      DOMAIN,
    );
    expect(pathed?.mode).toBe("path");
  });

  test("a URL is only offered in a mode the instance can actually serve", () => {
    const base = {
      publicUrl: "https://perch.test",
      previewOrigin: "https://perch.test:8443",
      workspaceId: "ws-1",
      port: 5173,
    };
    expect(previewUrl({ ...base, previewDomain: DOMAIN, workspaceSlug: "nest" })).toBe(
      `https://5173--nest.${DOMAIN}/`,
    );
    // No preview domain, or a slug DNS could not carry: path mode.
    expect(previewUrl({ ...base, workspaceSlug: "nest" })).toBe(
      "https://perch.test:8443/p/ws-1/5173/",
    );
    expect(previewUrl({ ...base, previewDomain: DOMAIN, workspaceSlug: "a nest!" })).toBe(
      "https://perch.test:8443/p/ws-1/5173/",
    );
    // Laptop mode is plain HTTP on its own port, and a preview of it says so: Perch answers the
    // preview hostname on the same listener.
    expect(
      previewUrl({
        ...base,
        publicUrl: "http://localhost:3000",
        previewDomain: DOMAIN,
        workspaceSlug: "nest",
      }),
    ).toBe(`http://5173--nest.${DOMAIN}:3000/`);
    expect(previewUrl({ ...base, path: "/about" })).toBe(
      "https://perch.test:8443/p/ws-1/5173/about",
    );
  });

  test("and never on Perch's own origin, however it is spelled (ADR-0197)", () => {
    const base = { publicUrl: "https://perch.test", workspaceId: "ws-1", port: 5173 };
    for (const previewOrigin of [
      undefined,
      null,
      "",
      "https://perch.test",
      "https://perch.test/",
      "https://PERCH.test:443",
      "not an address",
    ]) {
      expect(previewUrl({ ...base, previewOrigin }), String(previewOrigin)).toBeNull();
      expect(shareUrl({ ...base, previewOrigin, token: "tok" }), String(previewOrigin)).toBeNull();
    }
  });

  test("a share link is that URL with its token on it", () => {
    const url = new URL(
      shareUrl({
        publicUrl: "https://perch.test",
        previewOrigin: "https://perch.test:8443",
        workspaceId: "ws-1",
        port: 5173,
        path: "/about",
        token: "tok_123",
      }) ?? "",
    );
    expect(url.origin).toBe("https://perch.test:8443");
    expect(url.pathname).toBe("/p/ws-1/5173/about");
    expect(url.searchParams.get(SHARE_QUERY)).toBe("tok_123");
  });
});

describe("the proxy", () => {
  const target = { host: "127.0.0.1", port: 5173 };

  test("the dev server is asked as itself, without Perch's credentials", () => {
    const request = new Request("https://perch.test/p/ws-1/5173/index.html", {
      headers: {
        cookie: "perch.session=secret",
        authorization: "Bearer pat_secret",
        accept: "text/html",
        "accept-encoding": "gzip",
        connection: "keep-alive",
        host: "perch.test",
      },
    });
    const out = upstreamRequest({ target, path: "/index.html", request });
    expect(out.url).toBe("http://127.0.0.1:5173/index.html");
    // AGENTS.md §1.6 in the small: Perch's session cookie is Perch's.
    expect(out.headers.get("cookie")).toBeNull();
    expect(out.headers.get("authorization")).toBeNull();
    // Hop-by-hop headers are this hop's, not the next one's.
    expect(out.headers.get("connection")).toBeNull();
    expect(out.headers.get("accept")).toBe("text/html");
    expect(out.headers.get("host")).toBe("127.0.0.1:5173");
    expect(out.headers.get("x-forwarded-host")).toBe("perch.test");
    expect(out.headers.get("x-forwarded-proto")).toBe("https");
  });

  test("the app is sent what is its own: its cookies, its token, and nothing of Perch's", () => {
    const seen = (headers: Record<string, string>) =>
      upstreamHeaders(new Request("http://perch.test/", { headers }), { port: 5173 });
    const cookies = [
      "sid=abc",
      "better-auth.session_token=perchs",
      "__Secure-better-auth.session_data=perchs",
      "perch_preview_ticket=perchs",
      "perch_preview_share=perchs",
      "=better-auth.session_token=perchs",
      "theme=dark",
    ];
    expect(seen({ cookie: cookies.join("; ") }).get("cookie")).toBe("sid=abc; theme=dark");
    expect(seen({ cookie: cookies.slice(1, 5).join(";") }).get("cookie")).toBeNull();
    for (const own of ["Bearer app-jwt", "Basic dXNlcjpwYXNz", "Bearer pk_test_123"]) {
      expect(seen({ authorization: own }).get("authorization")).toBe(own);
    }
    for (const perchs of ["pat_x", "pk_x", "prt_x", "pbot_x"]) {
      for (const scheme of ["Bearer", "bearer "]) {
        expect(seen({ authorization: `${scheme} ${perchs}` }).get("authorization")).toBeNull();
      }
    }
    // The page's own address goes along with everything it asks for, ticket and all.
    const referer = "https://5173--nest.perch.test/a?perch_preview=t&b=%2F";
    expect(seen({ referer }).get("referer")).toBe("https://5173--nest.perch.test/a?b=%2F");
  });

  test("a ticket and a share are taken off an address, and nothing else of it is touched", () => {
    expect(withoutPerchQuery("/?perch_share=tok&a=1")).toBe("/?a=1");
    expect(withoutPerchQuery("/?a=%20+&perch_preview=t&b&b=2#c?perch_share=x")).toBe(
      "/?a=%20+&b&b=2#c?perch_share=x",
    );
    expect(withoutPerchQuery("/x?perch_preview=t")).toBe("/x");
    expect(withoutPerchQuery("/x?perch%5Fshare=t&q=perch_share=1")).toBe("/x?q=perch_share=1");
    expect(withoutPerchQuery("/x?")).toBe("/x?");
    expect(withoutPerchQuery("/x")).toBe("/x");
  });

  test("the dev server is asked by a name it has, and told the one the browser has", () => {
    const request = new Request("http://api:3000/p/ws-1/5173/", {
      headers: { "x-forwarded-proto": "http, https", "x-forwarded-host": "elsewhere.test" },
    });
    const out = upstreamRequest({
      target: { host: "3f2a9c1b7d44", port: 5173 },
      path: "/",
      request,
      address: { proto: "https", host: "perch.test:8443" },
    });
    // Dialled where the container is, and never called by the container's name.
    expect(out.url).toBe("http://3f2a9c1b7d44:5173/");
    expect(out.headers.get("host")).toBe("127.0.0.1:5173");
    expect(out.headers.get("x-forwarded-proto")).toBe("https");
    expect(out.headers.get("x-forwarded-host")).toBe("perch.test:8443");
    expect(upstreamWebSocketUrl({ host: "::1", port: 5173 }, "/hmr")).toBe("ws://[::1]:5173/hmr");
  });

  test("a socket goes with the same headers, and a handshake of its own", () => {
    expect(
      socketHeaders([
        ["Host", "127.0.0.1:5173"],
        ["cookie", "sid=abc"],
        ["origin", "https://5173--nest.perch.test"],
        ["Sec-WebSocket-Key", "x"],
        ["sec-websocket-protocol", "vite-hmr"],
      ]),
    ).toEqual({ host: "127.0.0.1:5173", cookie: "sid=abc" });
  });

  test("a redirect to the dev server's own origin lands under the prefix", () => {
    const options = { target, prefix: "/p/ws-1/5173" };
    expect(rewriteLocation("http://127.0.0.1:5173/login", options)).toBe("/p/ws-1/5173/login");
    expect(rewriteLocation("/login", options)).toBe("/p/ws-1/5173/login");
    // Somewhere else entirely stays somewhere else entirely.
    expect(rewriteLocation("https://accounts.google.com/o/oauth2", options)).toBeNull();
    expect(rewriteLocation("//evil.test/", options)).toBeNull();
    // Wildcard mode has its own origin: nothing to rewrite.
    expect(rewriteLocation("/login", { target })).toBeNull();
  });

  test("a whole address of the dev server's own is one on the preview, whatever it calls itself", () => {
    // Built from the Host it was asked with, which is a name on another machine to the browser.
    expect(rewriteLocation("http://127.0.0.1:5173/items/", { target })).toBe("/items/");
    const hosted = { target: { host: "3f2a9c1b7d44", port: 5173 } };
    for (const own of ["127.0.0.1", "localhost", "LOCALHOST", "[::1]", "3f2a9c1b7d44"]) {
      for (const scheme of ["http", "https"]) {
        const at = `${scheme}://${own}:5173`;
        expect(rewriteLocation(`${at}/items/?a=1#b`, hosted), at).toBe("/items/?a=1#b");
        expect(rewriteLocation(at, { ...hosted, prefix: "/p/ws-1/5173" })).toBe("/p/ws-1/5173/");
      }
    }
    expect(rewriteLocation("http://127.0.0.1:9/items/", { target })).toBeNull();
    expect(
      new URL(rewriteLocation("http://127.0.0.1:5173//a.test/", { target }) ?? "", "http://b.test"),
    ).toMatchObject({ host: "b.test", pathname: "//a.test/" });
    expect(rewriteLocation("http://127.0.0.1:5173.evil.test/", { target })).toBeNull();
    // Or from the address it was told the browser has, without the prefix it knows nothing of.
    const shared = {
      target,
      prefix: "/p/ws-1/5173",
      address: { proto: "https" as const, host: "perch.test:8443" },
    };
    expect(rewriteLocation("https://perch.test:8443/login", shared)).toBe("/p/ws-1/5173/login");
    // An app that was told its prefix says it already.
    expect(rewriteLocation("/p/ws-1/5173/login", shared)).toBe("/p/ws-1/5173/login");
  });

  test("the answer comes back whole, minus what was only for this hop", () => {
    const upstream = new Response("<!doctype html>", {
      status: 200,
      headers: {
        "content-type": "text/html",
        "transfer-encoding": "chunked",
        "set-cookie": "sid=1; Path=/",
      },
    });
    const out = downstreamResponse(upstream, { target });
    expect(out.headers.get("content-type")).toBe("text/html");
    expect(out.headers.get("transfer-encoding")).toBeNull();
    expect(out.headers.get("set-cookie")).toBe("sid=1; Path=/");
    expect(out.headers.get("cache-control")).toBe("no-store");
  });

  test("no answer sets a cookie Perch would read, or one for the whole site", () => {
    // Cookies know a host and not its ports, so what a dev server sets, Perch is sent.
    for (const perchs of [
      "better-auth.session_token=x; Path=/api",
      "__Secure-better-auth.session_token=x; Path=/; Secure",
      "__Host-Http-better-auth.session_data=x; Path=/; Secure; HttpOnly",
      "Better-Auth.session_token=x",
      "perch_preview_ticket=x; Path=/",
      // A cookie with no name is sent back as its value alone.
      "=better-auth.session_token=x; Path=/",
      "  = perch_preview_share=x",
    ]) {
      expect(confineCookie(perchs), perchs).toBeNull();
    }
    expect(confineCookie("sid=1; Domain=.perch.test; Path=/; domain = perch.test; HttpOnly")).toBe(
      "sid=1; Path=/; HttpOnly",
    );
    expect(confineCookie("domain=mine; Path=/")).toBe("domain=mine; Path=/");
    expect(confineCookie("not-better-auth=mine")).toBe("not-better-auth=mine");
  });

  test("where previews share an origin, a cookie is kept to its own by its path", () => {
    const prefix = "/p/ws-1/5173";
    for (const [set, kept] of [
      ["sid=1; Path=/; HttpOnly", `sid=1; Path=${prefix}; HttpOnly`],
      ["sid=1; path = /app ; Secure", `sid=1; path =${prefix}/app; Secure`],
      // The browser puts one with no path beside the page that set it, which is under the prefix.
      ["sid=1", "sid=1"],
      ["sid=1; Path=", "sid=1; Path="],
      [`sid=1; Path=${prefix}/app`, `sid=1; Path=${prefix}/app`],
      ["sid=1; Path=/p/ws-1/51730", `sid=1; Path=${prefix}/p/ws-1/51730`],
      ["path=/; Path=/", `path=/; Path=${prefix}`],
    ] as const) {
      expect(confineCookie(set, prefix), set).toBe(kept);
    }
  });

  test("a page that will not be framed may be by Perch, and by nobody else it did not name", () => {
    const perch = "https://perch.test";
    const framed = (headers: Record<string, string>) => {
      const out = new Headers(headers);
      framableBy(out, [perch]);
      expect(out.get("x-frame-options")).toBeNull();
      return out.get("content-security-policy");
    };
    expect(framed({ "x-frame-options": "DENY" })).toBe(`frame-ancestors ${perch}`);
    expect(framed({ "x-frame-options": "sameorigin" })).toBe(`frame-ancestors 'self' ${perch}`);
    expect(
      framed({
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'; img-src *",
      }),
    ).toBe(`default-src 'self'; frame-ancestors ${perch}; img-src *`);
    expect(
      framed({
        "content-security-policy": "script-src 'self', frame-ancestors 'self' https://a.test",
      }),
    ).toBe(`script-src 'self', frame-ancestors 'self' https://a.test ${perch}`);
    expect(
      framed({ "x-frame-options": "SAMEORIGIN", "content-security-policy": "script-src 'self'" }),
    ).toBe(`script-src 'self'; frame-ancestors 'self' ${perch}`);
    // One that says nothing about frames is left saying nothing.
    expect(framed({ "content-security-policy": "script-src 'self'" })).toBe("script-src 'self'");
    expect(framed({})).toBeNull();
  });

  test("an answer cannot reach past the preview it is from", () => {
    const upstream: [string, string][] = [
      ["set-cookie", "sid=1; Domain=perch.test"],
      ["set-cookie", "perch_preview_share=x"],
      ["set-cookie", "theme=dark"],
      ["clear-site-data", '"cookies"'],
      ["strict-transport-security", "max-age=31536000; includeSubDomains"],
      ["service-worker-allowed", "/"],
    ];
    const shared = downstreamHeaders(upstream, { target, prefix: "/p/ws-1/5173" });
    expect(shared.getSetCookie()).toEqual(["sid=1", "theme=dark"]);
    expect(shared.get("clear-site-data")).toBeNull();
    expect(shared.get("strict-transport-security")).toBeNull();
    expect(shared.get("service-worker-allowed")).toBeNull();
    // On a hostname of its own the whole origin is the preview's, and its worker may have all of it.
    const alone = downstreamHeaders(upstream, { target });
    expect(alone.getSetCookie()).toEqual(["sid=1", "theme=dark"]);
    expect(alone.get("service-worker-allowed")).toBe("/");
  });

  test("a real round trip against a real server, streamed", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/echo") {
          return new Response(request.body, { headers: { "content-type": "text/plain" } });
        }
        if (url.pathname === "/go") {
          return new Response(null, { status: 302, headers: { location: "/landed" } });
        }
        return new Response(`hello from ${url.pathname}`, {
          headers: { "content-type": "text/plain" },
        });
      },
    });
    const live = { host: "127.0.0.1", port: server.port as number };
    try {
      const answered = await proxyRequest({
        target: live,
        path: "/index.html",
        request: new Request("https://perch.test/p/ws-1/1/index.html"),
      });
      expect(await answered.text()).toBe("hello from /index.html");

      const posted = await proxyRequest({
        target: live,
        path: "/echo",
        request: new Request("https://perch.test/p/ws-1/1/echo", {
          method: "POST",
          body: "round trip",
        }),
      });
      expect(await posted.text()).toBe("round trip");

      const redirected = await proxyRequest({
        target: live,
        path: "/go",
        request: new Request("https://perch.test/p/ws-1/1/go"),
        prefix: "/p/ws-1/1",
      });
      expect(redirected.status).toBe(302);
      expect(redirected.headers.get("location")).toBe("/p/ws-1/1/landed");
    } finally {
      server.stop(true);
    }
  });

  test("a compressed answer arrives readable: fetch has already unpacked it", async () => {
    const page = "<!doctype html><title>gz</title>".repeat(50);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        const body = Bun.gzipSync(page);
        return new Response(body, {
          headers: { "content-encoding": "gzip", "content-length": String(body.byteLength) },
        });
      },
    });
    try {
      const answered = await proxyRequest({
        target: { host: "127.0.0.1", port: server.port as number },
        path: "/",
        request: new Request("https://perch.test/", { headers: { "accept-encoding": "gzip" } }),
      });
      expect(await answered.clone().text()).toBe(page);
      expect(answered.headers.get("content-encoding")).toBeNull();
      expect(answered.headers.get("content-length")).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("and so does one that is packed the other way, or says so of nothing at all", async () => {
    // `deflate` comes with zlib's wrapper and without it, and browsers take both.
    const packed: Record<string, [string, Buffer]> = {
      "/wrapped": ["deflate", deflateSync("a page")],
      "/bare": ["deflate", deflateRawSync("a page")],
      "/nothing": ["gzip", Buffer.alloc(0)],
    };
    const server = createServer((request, response) => {
      const [coding, body] = packed[request.url ?? ""] ?? ["identity", Buffer.alloc(0)];
      response.setHeader("content-encoding", coding);
      response.end(body);
    });
    await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
    const { port } = server.address() as AddressInfo;
    try {
      const read = Object.keys(packed).map(async (path) =>
        (
          await ask(`http://127.0.0.1:${port}${path}`, { method: "GET", headers: new Headers() })
        ).text(),
      );
      expect(await Promise.all(read)).toEqual(["a page", "a page", ""]);
    } finally {
      server.close();
    }
  });

  test("a browser that leaves before the answer has begun takes the question back", async () => {
    let open = 0;
    const quiet = createTcpServer((socket) => {
      open += 1;
      socket.on("error", () => {});
      socket.on("close", () => {
        open -= 1;
      });
      socket.resume();
    });
    await new Promise<void>((up) => quiet.listen(0, "127.0.0.1", up));
    const { port } = quiet.address() as AddressInfo;
    try {
      const browser = new AbortController();
      const asked = proxyRequest({
        target: { host: "127.0.0.1", port },
        path: "/",
        request: new Request("https://perch.test/", { signal: browser.signal }),
      });
      while (open === 0) await Bun.sleep(5);
      browser.abort();
      await expect(asked).rejects.toThrow("the browser has left");
      for (const stop = Date.now() + 5_000; open > 0 && Date.now() < stop; ) await Bun.sleep(5);
      expect(open).toBe(0);
    } finally {
      quiet.close();
    }
  });

  test("the time limit is for the answer to begin, not for a stream to end", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (const line of ["data: one\n\n", "data: two\n\n"]) {
                controller.enqueue(new TextEncoder().encode(line));
                await Bun.sleep(400);
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    try {
      const answered = await proxyRequest({
        target: { host: "127.0.0.1", port: server.port as number },
        path: "/events",
        request: new Request("https://perch.test/events"),
        timeoutMs: 300,
      });
      expect(await answered.text()).toBe("data: one\n\ndata: two\n\n");
    } finally {
      server.stop(true);
    }
  });

  test("an upload has as long as it takes: the limit counts from the last of it", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => new Response(String((await request.arrayBuffer()).byteLength)),
    });
    const live = { host: "127.0.0.1", port: server.port as number };
    try {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let sent = 0; sent < 8; sent += 1) {
            controller.enqueue(new Uint8Array(1_000));
            await Bun.sleep(100);
          }
          controller.close();
        },
      });
      const answered = await proxyRequest({
        target: live,
        path: "/upload",
        request: new Request("https://perch.test/upload", { method: "POST", body }),
        timeoutMs: 400,
      });
      expect(await answered.text()).toBe("8000");
    } finally {
      server.stop(true);
    }
  });

  test("a dev server that takes the request and says nothing is not one that is not there", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const babble = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket) => void socket.end("SSH-2.0-nobody\r\n") },
    });
    const from = (port: number) =>
      proxyRequest({
        target: { host: "127.0.0.1", port },
        path: "/",
        request: new Request("https://perch.test/"),
        timeoutMs: 300,
      });
    try {
      const silent = await from(server.port).catch((error: unknown) => error);
      expect(silent).toBeInstanceOf(PreviewFailed);
      expect((silent as Error).message).toBe("the preview did not answer in time");
      const strange = await from(babble.port).catch((error: unknown) => error);
      expect(strange).toBeInstanceOf(PreviewFailed);
      expect((strange as Error).message).toContain("does not speak HTTP");
    } finally {
      server.stop(true);
      babble.stop(true);
    }
  });

  test("what nobody has read yet is not taken from the dev server, nor sent before it wants it", async () => {
    const piece = Buffer.alloc(64 * 1024, 7);
    let offered = 0;
    const server = createServer((_request, response) => {
      const more = () => {
        while (offered < 200 * MB) {
          offered += piece.byteLength;
          if (!response.write(piece)) return void response.once("drain", more);
        }
        response.end();
      };
      more();
    });
    // One that takes the first of an upload and then has something else to do.
    const busy = createTcpServer((socket) => socket.once("data", () => socket.pause()));
    const listening = async (one: Server) => {
      await new Promise<void>((up) => one.listen(0, "127.0.0.1", up));
      return { host: "127.0.0.1", port: (one.address() as AddressInfo).port };
    };
    try {
      const answered = await proxyRequest({
        target: await listening(server),
        path: "/",
        request: new Request("https://perch.test/"),
      });
      const reader = answered.body?.getReader();
      let read = 0;
      // It stops and starts: a browser on a slow line is not one that never asks for more.
      for (let i = 0; i < 8; i += 1) {
        read += (await reader?.read())?.value?.byteLength ?? 0;
        await Bun.sleep(5);
      }
      await Bun.sleep(500);
      expect(offered).toBeLessThan(16 * MB);
      // It is all there for a reader who comes back to it.
      for (let next = await reader?.read(); !next?.done; next = await reader?.read()) {
        read += next?.value?.byteLength ?? 0;
      }
      expect(read).toBe(200 * MB);

      let sent = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await Bun.sleep(0);
            sent += piece.byteLength;
            controller.enqueue(piece);
          },
        },
        { highWaterMark: 0 },
      );
      const upload = proxyRequest({
        target: await listening(busy),
        path: "/",
        request: new Request("https://perch.test/", { method: "POST", body }),
        timeoutMs: 700,
      });
      await expect(upload).rejects.toThrow("did not answer in time");
      expect(sent).toBeLessThan(16 * MB);
    } finally {
      server.closeAllConnections();
      server.close();
      busy.close();
    }
  }, 30_000);

  test("every way an answer can say where it ends", async () => {
    const body = "x".repeat(70_000);
    const { port, stop } = saying({
      "/length": `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}and more`,
      "/chunked": `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;a=b\r\nhello\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\nX-After: 1\r\n\r\n`,
      "/close": `HTTP/1.0 200 OK\r\n\r\n${body}`,
      "/hints": `HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 201 Made it\r\nContent-Length: 2\r\nX: a\r\nX: b\r\nno header\r\n\r\nok`,
      "/none": "HTTP/1.1 304 Not Modified\nEtag: x\n\n",
      "/short": "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf",
      "/nothing": "",
    });
    const get = (path: string, method = "GET") =>
      ask(`http://127.0.0.1:${port}${path}`, { method, headers: new Headers() });
    try {
      expect(await (await get("/length")).text()).toBe(body);
      expect(await (await get("/chunked")).text()).toBe(`hello${body}`);
      expect(await (await get("/close")).text()).toBe(body);
      const hinted = await get("/hints");
      expect([hinted.status, hinted.statusText, hinted.headers.get("x")]).toEqual([
        201,
        "Made it",
        "a, b",
      ]);
      expect(await hinted.text()).toBe("ok");
      const same = await get("/none");
      expect([same.status, same.body, same.headers.get("etag")]).toEqual([304, null, "x"]);
      const head = await get("/length", "HEAD");
      expect([head.body, head.headers.get("content-length")]).toEqual([null, "70000"]);
      // Half a page is a broken page, and not a short one.
      await expect((await get("/short")).text()).rejects.toThrow("cut short");
      await expect(get("/nothing")).rejects.toThrow("hung up without an answer");
    } finally {
      stop();
    }
  });

  test("nothing listening is a named failure, not a hung request", async () => {
    // Port 1 needs root to bind, so nothing of ours is on it.
    await expect(
      proxyRequest({
        target: { host: "127.0.0.1", port: 1 },
        path: "/",
        request: new Request("https://perch.test/p/ws-1/1/"),
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/nothing is listening on port 1/);
  });

  test("HMR knows where to connect", () => {
    expect(upstreamWebSocketUrl(target, "/?token=abc")).toBe("ws://127.0.0.1:5173/?token=abc");
  });
});

describe("share links", () => {
  test("Perch keeps the hash, the holder keeps the token", async () => {
    const token = mintShareToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(mintShareToken()).not.toBe(token);
    const hash = await hashShareToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(await hashShareToken(token)).toBe(hash);
  });

  test("a share opens one port in one workspace until it expires", () => {
    const now = new Date("2026-09-15T12:00:00Z");
    const share: ShareRecord = {
      workspaceId: "ws-1",
      projectId: "p-1",
      runnerId: "r-1",
      port: 5173,
      path: "/",
      public: true,
      expiresAt: new Date("2026-09-16T12:00:00Z"),
      revokedAt: null,
    };
    expect(shareAllows(share, { workspaceId: "ws-1", port: 5173 }, now)).toEqual({ ok: true });
    expect(shareAllows(share, { workspaceId: "ws-1", port: 22 }, now)).toEqual({
      ok: false,
      reason: "wrong_port",
    });
    expect(shareAllows(share, { workspaceId: "ws-2", port: 5173 }, now)).toEqual({
      ok: false,
      reason: "wrong_workspace",
    });
    expect(
      shareAllows(share, { workspaceId: "ws-1", port: 5173 }, new Date("2026-09-17T00:00:00Z")),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      shareAllows({ ...share, revokedAt: now }, { workspaceId: "ws-1", port: 5173 }, now),
    ).toEqual({ ok: false, reason: "revoked" });
  });
});
