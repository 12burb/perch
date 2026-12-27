import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { errorResponseSchema } from "@perch/events";
import { eq } from "drizzle-orm";
import {
  hostAllowed,
  ownOriginOf,
  ProxyTrust,
  resolveClientAddress,
  trustedOrigins,
} from "../src/auth/edge.ts";
import type { Booted } from "../src/boot.ts";
import { bootTestApp, TEST_ADMIN } from "../src/testing.ts";

/**
 * The request edge (ADR-0172; review findings X-secu-05, A-co-10, X-secu-20, X-secu-19, A-co-22):
 * the Origin of cookie-authenticated writes and upgrades, the Host a request is addressed to, the
 * media type of a JSON body, and which address a request is recorded as coming from.
 */

let booted: Booted;
const BASE = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://3000--ws.preview.example.com";

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

/** A peer address for app.request, the way Bun.serve hands its server to the fetch handler. */
function fromPeer(address: string) {
  return {
    requestIP: () => ({ address, family: address.includes(":") ? "IPv6" : "IPv4", port: 1 }),
  };
}

function reason(body: unknown): unknown {
  return errorResponseSchema.parse(body).error.details?.reason;
}

let cookie = "";
let ws = "";

beforeAll(async () => {
  booted = await bootTestApp({
    PERCH_PREVIEW_DOMAIN: "preview.example.com",
    PERCH_TRUSTED_PROXIES: "10.0.0.0/8",
    PERCH_ALLOWED_HOSTS: "perch.internal",
  });
  const res = await booted.app.request(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Edge",
      email: "edge@example.test",
      password: "correct horse battery staple",
    }),
  });
  expect(res.status).toBe(200);
  cookie = cookiesFrom(res);
  const created = await booted.app.request(`${BASE}/api/workspaces`, {
    method: "POST",
    headers: { origin: BASE, cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "Edge" }),
  });
  ws = ((await created.json()) as { id: string }).id;
}, 60_000);

afterAll(async () => {
  await booted.close();
});

describe("a cookie-authenticated write or upgrade comes from Perch's own pages", () => {
  test("a page on Vite's usual port is somebody's project, unless Perch is run from source", async () => {
    // Laptop mode shares `localhost`, and with it the cookie, with every dev server on the machine.
    const path = `${BASE}/api/workspaces/${ws}/deploy-key/rotate`;
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173"]) {
      const write = await booted.app.request(path, { method: "POST", headers: { cookie, origin } });
      expect(write.status).toBe(403);
      expect(reason(await write.json())).toBe("cross_origin");
      const upgrade = await booted.app.request(`${BASE}/api/ws`, {
        headers: { cookie, origin, upgrade: "websocket" },
      });
      expect(upgrade.status).toBe(403);
      expect(trustedOrigins(booted.env)).not.toContain(origin);
      expect(trustedOrigins({ ...booted.env, webDev: true })).toContain(origin);
    }
  });

  test("a body-less POST from a same-site preview is refused; from Perch it works", async () => {
    const path = `${BASE}/api/workspaces/${ws}/deploy-key/rotate`;
    const foreign = await booted.app.request(path, {
      method: "POST",
      headers: { cookie, origin: PREVIEW_ORIGIN, "content-type": "text/plain" },
    });
    expect(foreign.status).toBe(403);
    expect(reason(await foreign.json())).toBe("cross_origin");
    const noOrigin = await booted.app.request(path, {
      method: "POST",
      headers: { cookie, "sec-fetch-site": "same-site" },
    });
    expect(noOrigin.status).toBe(403);
    const own = await booted.app.request(path, {
      method: "POST",
      headers: { cookie, origin: BASE },
    });
    expect(own.status).toBe(200);
  });

  test("a read is not an Origin matter, and a bearer caller is not a cookie", async () => {
    const read = await booted.app.request(`${BASE}/api/workspaces`, {
      headers: { cookie, origin: PREVIEW_ORIGIN },
    });
    expect(read.status).toBe(200);
    const minted = await booted.app.request(`${BASE}/api/me/tokens`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ name: "cli", scopes: ["admin"] }),
    });
    const { token } = (await minted.json()) as { token: string };
    const bearer = await booted.app.request(`${BASE}/api/workspaces/${ws}/deploy-key/rotate`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, origin: PREVIEW_ORIGIN },
    });
    expect(bearer.status).toBe(200);
  });

  test("a caller nobody knows has only a small body read, and a bot without a token none", async () => {
    // Forty megabytes, if anybody asks for them.
    const large = async (path: string, headers: Record<string, string> = {}) => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 40) return controller.close();
          sent += 1;
          controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
        },
      });
      const res = await booted.app.fetch(
        new Request(`${BASE}${path}`, {
          method: "POST",
          headers: { origin: BASE, "content-type": "application/json", ...headers },
          body,
        }),
      );
      return { status: res.status, sent };
    };
    const signIn = await large("/api/auth/sign-in/email");
    expect(signIn.status).toBe(422);
    expect(signIn.sent).toBeLessThanOrEqual(4);
    const setup = await large("/api/setup");
    expect(setup.status).toBe(422);
    expect(setup.sent).toBeLessThanOrEqual(4);
    // The token is looked at first, so one that is not there, or not one, is all that is said.
    const upload = await large("/api/bot/files.upload", {
      "content-type": "multipart/form-data; boundary=x",
    });
    expect(upload.status).toBe(401);
    expect(upload.sent).toBeLessThanOrEqual(1);
    const wrong = await booted.app.request(`${BASE}/api/bot/chat.postMessage`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer pbot_nobody" },
      body: JSON.stringify({ nothing: "right" }),
    });
    expect(wrong.status).toBe(401);
    // Somebody who is signed in sends what the route itself allows.
    const known = await large(`/api/workspaces/${ws}/channels`, { cookie });
    expect(known.sent).toBe(40);
  });

  test("the /api/ws and terminal upgrades refuse another origin", async () => {
    const upgrade = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13" };
    const socket = await booted.app.request(`${BASE}/api/ws`, {
      headers: { ...upgrade, cookie, origin: PREVIEW_ORIGIN },
    });
    expect(socket.status).toBe(403);
    expect(reason(await socket.json())).toBe("cross_origin");
    const terminal = await booted.app.request(
      `${BASE}/api/workspaces/${ws}/projects/${crypto.randomUUID()}/terminal`,
      { headers: { ...upgrade, cookie, origin: "null" } },
    );
    expect(terminal.status).toBe(403);
    expect(reason(await terminal.json())).toBe("cross_origin");
  });

  test("a JSON route refuses a body in another media type (415), not an internal error", async () => {
    const res = await booted.app.request(`${BASE}/api/workspaces`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "text/plain" },
      body: JSON.stringify({ name: "Sneaky" }),
    });
    expect(res.status).toBe(415);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe("validation");
  });
});

describe("a request must be addressed to one of this instance's names (DNS rebinding)", () => {
  const setup = (host: string) =>
    booted.app.request(`http://${host}/api/instance`, { headers: { host } });

  test("a foreign name is refused, even for the public routes", async () => {
    const res = await setup("attacker.example:3000");
    expect(res.status).toBe(403);
    expect(reason(await res.json())).toBe("host_not_allowed");
    const wizard = await booted.app.request("http://attacker.example/api/setup", {
      method: "POST",
      headers: { host: "attacker.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(wizard.status).toBe(403);
  });

  test("the public name, loopback, IP literals, the preview domain and listed names are answered", async () => {
    for (const host of [
      "localhost:3000",
      "127.0.0.1:3000",
      "[::1]:3000",
      "192.168.0.5:3000",
      "perch.localhost",
      "perch.internal",
    ]) {
      expect((await setup(host)).status, host).toBe(200);
    }
    // A preview host goes to the preview proxy, which has no such workspace: not the host guard.
    const preview = await setup("3000--ws.preview.example.com");
    expect(preview.status).toBe(404);
  });

  test("the runner lane is reached by service name and is not refused for it", async () => {
    const res = await booted.app.request("http://api:3000/api/runner", {
      headers: { host: "api:3000" },
    });
    // Refused for having no connect token, which is the runner channel's own answer.
    expect(reason(await res.json())).toBe("runner_token_invalid");
  });

  test("hostAllowed reads the name, not the port or the case", () => {
    const env = booted.env;
    expect(hostAllowed("LOCALHOST:9999", env)).toBe(true);
    expect(hostAllowed("preview.example.com.evil.test", env)).toBe(false);
    expect(hostAllowed("evil-preview.example.com", env)).toBe(false);
    expect(hostAllowed("", env)).toBe(false);
  });
});

describe("one list of names decides who may sign in, write and open a socket", () => {
  const ALLOWED = { "content-type": "application/json" };

  /** Signs in at a name, as a page there does it: its own Origin, and the Host it was opened by. */
  async function signIn(app: Booted, origin: string, host = new URL(origin).host) {
    // Behind a proxy that ends TLS the request itself is plain http, whatever the page is on.
    return app.app.request(`http://${host}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { ...ALLOWED, origin, host },
      body: JSON.stringify({ email: TEST_ADMIN.email, password: TEST_ADMIN.password }),
    });
  }

  test("a listed name, an address and a loopback name are Perch's own, from sign-in on", async () => {
    const app = await bootTestApp({
      PERCH_PUBLIC_URL: "https://perch.example.com",
      PERCH_PREVIEW_DOMAIN: "preview.example.com",
      PERCH_ALLOWED_HOSTS: "perch.lan",
    });
    try {
      for (const origin of [
        "https://perch.example.com",
        "https://perch.lan",
        "https://perch.lan:8443",
        "https://192.168.1.10",
        "http://localhost:3000",
      ]) {
        const { host } = new URL(origin);
        const signedIn = await signIn(app, origin);
        expect(signedIn.status, origin).toBe(200);
        const session = cookiesFrom(signedIn);
        // The write and the socket that follow go by the same answer.
        const write = await app.app.request(`http://${host}/api/me`, {
          method: "PATCH",
          headers: { ...ALLOWED, origin, host, cookie: session },
          body: JSON.stringify({ name: "Admin" }),
        });
        expect(write.status, origin).toBe(200);
        const upgrade = await app.app.request(`http://${host}/api/ws`, {
          headers: { origin, host, cookie: session, upgrade: "websocket" },
        });
        expect(upgrade.status, origin).not.toBe(403);
      }
      const session = cookiesFrom(await signIn(app, "https://perch.lan"));
      for (const [origin, host] of [
        ["https://elsewhere.example.com", "perch.lan"],
        // Another of Perch's names is another origin all the same.
        ["https://localhost:3000", "perch.lan"],
        // Another port of a listed name is whatever runs there.
        ["https://perch.lan:9000", "perch.lan"],
        // Plain http at the public name is not the page that TLS vouches for.
        ["http://perch.example.com", "perch.example.com"],
        ["null", "perch.lan"],
      ] as const) {
        expect((await signIn(app, origin, host)).status, origin).toBe(403);
        if (host !== "perch.lan") continue;
        const write = await app.app.request(`http://${host}/api/me`, {
          method: "PATCH",
          headers: { ...ALLOWED, origin, host, cookie: session },
          body: JSON.stringify({ name: "Not me" }),
        });
        expect(write.status, origin).toBe(403);
      }
      // A preview's pages are never Perch's own, and on its name even this path is the dev server's, so
      // it does not get as far as sign-in: there is no such workspace to preview here.
      const preview = "3000--ws.preview.example.com";
      expect((await signIn(app, `https://${preview}`, preview)).status).toBe(404);
      const view = {
        header: (name: string) => ({ origin: `https://${preview}`, host: preview })[name],
      };
      expect(ownOriginOf({ ...view, url: `http://${preview}/` }, app.env)).toBeUndefined();
    } finally {
      await app.close();
    }
  }, 60_000);

  test("localhost and 127.0.0.1 are one laptop, whichever the public URL names", async () => {
    const app = await bootTestApp({ PERCH_PUBLIC_URL: "http://127.0.0.1:3000" });
    try {
      expect((await signIn(app, "http://localhost:3000")).status).toBe(200);
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe("the client address believes X-Forwarded-For only from a trusted proxy", () => {
  const trust = new ProxyTrust(["10.0.0.0/8"]);

  test("resolveClientAddress walks from the right past trusted proxies", () => {
    const forged = { forwardedFor: "203.0.113.9", realIp: undefined };
    expect(resolveClientAddress("198.51.100.7", forged, trust)).toBe("198.51.100.7");
    expect(
      resolveClientAddress(
        "10.0.0.2",
        { forwardedFor: "198.51.100.1, 203.0.113.9, 10.0.0.9", realIp: undefined },
        trust,
      ),
    ).toBe("203.0.113.9");
    expect(
      resolveClientAddress("10.0.0.2", { forwardedFor: undefined, realIp: "203.0.113.5" }, trust),
    ).toBe("203.0.113.5");
    expect(resolveClientAddress("::ffff:198.51.100.7", forged, trust)).toBe("198.51.100.7");
    expect(resolveClientAddress("127.0.0.1", forged, trust)).toBe("203.0.113.9");
    expect(resolveClientAddress(undefined, forged, trust)).toBeUndefined();
  });

  test("the audit row records the peer, not a header the peer wrote", async () => {
    const rename = (name: string, peer: string, forwardedFor: string) =>
      booted.app.request(
        `${BASE}/api/workspaces/${ws}`,
        {
          method: "PATCH",
          headers: {
            cookie,
            origin: BASE,
            "content-type": "application/json",
            "x-forwarded-for": forwardedFor,
          },
          body: JSON.stringify({ name }),
        },
        fromPeer(peer),
      );
    expect((await rename("Edge 2", "198.51.100.7", "203.0.113.66")).status).toBe(200);
    expect((await rename("Edge 3", "10.0.0.2", "203.0.113.77, 10.0.0.5")).status).toBe(200);
    const audit = (await (
      await booted.app.request(`${BASE}/api/workspaces/${ws}/audit?action=workspace.updated`, {
        headers: { cookie },
      })
    ).json()) as { rows: { ip: string | null }[] };
    // Newest first: the two renames above.
    expect(audit.rows.slice(0, 2).map((row) => row.ip)).toEqual(["203.0.113.77", "198.51.100.7"]);
  });

  test("a sign-in sent without its length is from the same address as any other", async () => {
    const signIn = async (forwardedFor: string, chunked: boolean) => {
      const text = JSON.stringify({
        email: "edge@example.test",
        password: "correct horse battery staple",
      });
      const request = new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: BASE,
          "content-type": "application/json",
          "x-forwarded-for": forwardedFor,
          ...(chunked ? {} : { "content-length": String(text.length) }),
        },
        body: chunked ? new Blob([text]).stream() : text,
      });
      // Bun knows the peer of the request it handed over, and of no other object.
      const server = {
        requestIP: (asked: Request) =>
          asked === request ? { address: "10.0.0.2", family: "IPv4", port: 1 } : null,
      };
      const res = await booted.app.fetch(request, server);
      expect(res.status).toBe(200);
      const { token } = (await res.json()) as { token: string };
      const [row] = await booted.db.db
        .select({ ip: schema.authSession.ipAddress })
        .from(schema.authSession)
        .where(eq(schema.authSession.token, token));
      return row?.ip;
    };
    expect(await signIn("203.0.113.8", false)).toBe("203.0.113.8");
    expect(await signIn("203.0.113.9", true)).toBe("203.0.113.9");
  });
});

describe("a trusted proxy may be named rather than numbered", () => {
  test("names are looked up without failing on one that does not resolve", async () => {
    // Tests have no DNS to rely on: `localhost` resolves everywhere, `.invalid` nowhere (RFC 6761).
    const trust = new ProxyTrust(["localhost", "no-such-proxy.invalid"]);
    expect(trust.trusts("203.0.113.1")).toBe(false);
    await trust.refresh();
    expect(trust.trusts("127.0.0.1")).toBe(true);
    expect(trust.trusts("203.0.113.1")).toBe(false);
    expect(trust.trusts("not-an-address")).toBe(false);
    // So the compose file can name the tunnel's container, which is there only with its profile.
    const tunnel = { forwardedFor: "203.0.113.7", realIp: undefined };
    expect(resolveClientAddress("127.0.0.1", tunnel, trust)).toBe("203.0.113.7");
  });
});
