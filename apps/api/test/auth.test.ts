import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Writable } from "node:stream";
import { schema } from "@perch/db";
import { errorResponseSchema } from "@perch/events";
import { desc, eq, like } from "drizzle-orm";
import { Events, type MutableToken, OAuth2Server } from "oauth2-mock-server";
import type { Booted } from "../src/boot.ts";
import { createLogger } from "../src/logging.ts";
import { ensureProfile, updateProfile } from "../src/services/users.ts";
import { bootTestApp, TEST_ADMIN } from "../src/testing.ts";

/**
 * Task 0.8 at the HTTP level: email + password through better-auth's routes, the users profile row,
 * /api/me and api tokens, workspace creation, invites, and the generic OIDC flow against an in-process
 * provider. The browser flows (sign up, passkey sign-in, invite accepted) are e2e/auth.spec.ts.
 */

let booted: Booted;
let oidc: OAuth2Server;
const BASE = "http://localhost:3000";

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(
  path: string,
  init: RequestInit & { cookie?: string; token?: string; json?: unknown } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", BASE);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  return booted.app.request(`${BASE}${path}`, { ...init, headers, body });
}

async function signUp(name: string, email: string, password = "correct horse battery staple") {
  const res = await call("/api/auth/sign-up/email", {
    method: "POST",
    json: { name, email, password },
  });
  expect(res.status).toBe(200);
  return cookiesFrom(res);
}

type Person = { sub: string; email: string; email_verified: boolean; name: string };
const kimi: Person = {
  sub: "oidc-user-1",
  email: "kimi@example.test",
  email_verified: true,
  name: "Kimi",
};

/**
 * Single sign-on from the button to the provider and back, and its last answer: a session, or a
 * redirect that says why not. Signed in with `cookie`, it connects the provider to that account.
 */
async function throughProvider(
  person: Person,
  options: { cookie?: string; app?: Booted } = {},
): Promise<Response> {
  const app = options.app ?? booted;
  const ask = (path: string, init: RequestInit & { headers: Record<string, string> }) =>
    app.app.request(`${BASE}${path}`, init);
  // Both tokens it signs, the access token and then the id token: a provider says the same person
  // in its id token and its userinfo, and better-auth refuses one that does not.
  const sign = (token: MutableToken) => Object.assign(token.payload, person);
  oidc.service.once(Events.BeforeTokenSigning, (token: MutableToken) => {
    sign(token);
    oidc.service.once(Events.BeforeTokenSigning, sign);
  });
  oidc.service.once(Events.BeforeUserinfo, (userInfo) => {
    userInfo.body = { ...person };
  });
  const start = await ask(options.cookie ? "/api/auth/link-social" : "/api/auth/sign-in/social", {
    method: "POST",
    headers: {
      origin: BASE,
      "content-type": "application/json",
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify({
      provider: "oidc",
      callbackURL: "/",
      errorCallbackURL: options.cookie ? "/settings/security" : "/sign-in",
    }),
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const authorize = await fetch(url, { redirect: "manual" });
  const location = new URL(authorize.headers.get("location") ?? "");
  const cookie = [cookiesFrom(start), options.cookie].filter(Boolean).join("; ");
  return ask(`${location.pathname}${location.search}`, { headers: { cookie } });
}

beforeAll(async () => {
  oidc = new OAuth2Server();
  await oidc.issuer.keys.generate("RS256");
  await oidc.start(0, "127.0.0.1");
  booted = await bootTestApp({
    PERCH_OIDC_ISSUER: oidc.issuer.url ?? "",
    PERCH_OIDC_CLIENT_ID: "perch",
    PERCH_OIDC_CLIENT_SECRET: "perch-secret",
  });
}, 60_000);

afterAll(async () => {
  await booted.close();
  await oidc.stop();
}, 30_000);

describe("auth (task 0.8)", () => {
  let dawnCookie = "";
  let dawnId = "";

  test("sign up creates the better-auth user and the Perch profile row; /api/me reads it", async () => {
    dawnCookie = await signUp("Dawn", "Dawn@Example.test");
    const me = await call("/api/me", { cookie: dawnCookie });
    expect(me.status).toBe(200);
    const body = (await me.json()) as {
      id: string;
      email: string;
      handle: string;
      auth_kind: string;
    };
    dawnId = body.id;
    expect(body.email).toBe("dawn@example.test"); // better-auth normalizes emails
    expect(body.handle).toBe("dawn");
    expect(body.auth_kind).toBe("session");
    // A second Dawn gets a unique handle.
    const cookie2 = await signUp("Dawn Two", "dawn@other.test");
    const me2 = (await (await call("/api/me", { cookie: cookie2 })).json()) as { handle: string };
    expect(me2.handle).toBe("dawn-2");
  });

  test("unauthenticated requests get the forbidden shape; sign-in works; wrong passwords fail", async () => {
    const anon = await call("/api/me");
    expect(anon.status).toBe(403);
    const body = errorResponseSchema.parse(await anon.json());
    expect(body.error.details?.reason).toBe("unauthenticated");
    const bad = await call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: "dawn@example.test", password: "nope-nope-nope" },
    });
    expect(bad.status).toBe(401);
    const ok = await call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: "dawn@example.test", password: "correct horse battery staple" },
    });
    expect(ok.status).toBe(200);
    expect(cookiesFrom(ok)).toContain("better-auth.session_token");
  });

  test("PATCH /api/me validates handles and detects conflicts", async () => {
    const ok = await call("/api/me", {
      method: "PATCH",
      cookie: dawnCookie,
      json: { name: "Dawn Bird", tz: "Europe/Berlin" },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { tz: string }).tz).toBe("Europe/Berlin");
    const taken = await call("/api/me", {
      method: "PATCH",
      cookie: dawnCookie,
      json: { handle: "dawn-2" },
    });
    expect(taken.status).toBe(409);
    const invalid = await call("/api/me", {
      method: "PATCH",
      cookie: dawnCookie,
      json: { handle: "Not Valid!" },
    });
    expect(invalid.status).toBe(422);
  });

  test("people whose addresses begin alike sign up at the same moment, and each has a handle", async () => {
    const { db } = booted.db;
    const accounts = ["one", "two", "three"].map((host) => ({
      id: `race-${host}`,
      name: "Sam",
      email: `sam@${host}.test`,
    }));
    await db.insert(schema.authUser).values(accounts);
    const made = await Promise.all(
      accounts.map(({ id, email, name }) => ensureProfile(db, { authUserId: id, email, name })),
    );
    expect(made.map((one) => one.handle).sort()).toEqual(["sam", "sam-2", "sam-3"]);

    // And the same handle asked for by two of them goes to one.
    const both = await Promise.allSettled(
      made
        .slice(0, 2)
        .map((user) =>
          updateProfile(
            { db, bus: booted.bus },
            user,
            { handle: "samwise" },
            { actor: { type: "user", id: user.id }, meta: {} },
          ),
        ),
    );
    expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = both.find((one) => one.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "conflict", message: "handle is taken" });
  });

  test("an account whose sign-up stopped before its profile gets one at its next request", async () => {
    const cookie = await signUp("Halfway", "halfway@example.test");
    const { db } = booted.db;
    await db.delete(schema.users).where(eq(schema.users.email, "halfway@example.test"));
    const me = await call("/api/me", { cookie });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "halfway@example.test", handle: "halfway" });
    // One that is gone altogether is nobody, whatever a cookie still says of it.
    await db.delete(schema.authUser).where(eq(schema.authUser.email, "halfway@example.test"));
    expect((await call("/api/me", { cookie })).status).toBe(403);
  });

  test("api tokens: created once in plaintext, usable as Bearer, listed without the secret, revocable", async () => {
    const created = await call("/api/me/tokens", {
      method: "POST",
      cookie: dawnCookie,
      json: { name: "laptop", scopes: ["read", "write"] },
    });
    expect(created.status).toBe(201);
    const { token, id } = (await created.json()) as { token: string; id: string };
    expect(token.startsWith("pat_")).toBe(true);

    const viaToken = await call("/api/me", { token });
    expect(viaToken.status).toBe(200);
    expect(((await viaToken.json()) as { auth_kind: string; id: string }).auth_kind).toBe("token");

    const list = (await (await call("/api/me/tokens", { cookie: dawnCookie })).json()) as {
      tokens: Array<Record<string, unknown>>;
    };
    expect(list.tokens).toHaveLength(1);
    expect(list.tokens[0]?.token).toBeUndefined();
    expect(list.tokens[0]?.name).toBe("laptop");

    const bogus = await call("/api/me", { token: "pat_not-a-real-token" });
    expect(bogus.status).toBe(403);

    const revoked = await call(`/api/me/tokens/${id}`, { method: "DELETE", cookie: dawnCookie });
    expect(revoked.status).toBe(204);
    expect((await call("/api/me", { token })).status).toBe(403);
  });

  /** Everything a signed-in browser keeps, or only the session's own cookie. */
  const only = (jar: string, name: string) =>
    jar
      .split("; ")
      .filter((one) => one.startsWith(`${name}=`))
      .join("; ");

  async function signIn(email: string, password: string): Promise<Response> {
    return call("/api/auth/sign-in/email", { method: "POST", json: { email, password } });
  }

  /** The token out of the reset mail, from where better-auth looks it up. */
  async function resetToken(email: string): Promise<string> {
    const asked = await call("/api/auth/request-password-reset", {
      method: "POST",
      json: { email, redirectTo: "/reset-password" },
    });
    expect(asked.status).toBe(200);
    const [row] = await booted.db.db
      .select()
      .from(schema.authVerification)
      .where(like(schema.authVerification.identifier, "reset-password:%"))
      .orderBy(desc(schema.authVerification.createdAt))
      .limit(1);
    return row?.identifier.replace("reset-password:", "") ?? "";
  }

  test("a password reset signs every session out at once, also one a cookie still vouches for", async () => {
    const jar = await signUp("Robin", "robin@example.test");
    const other = cookiesFrom(await signIn("robin@example.test", "correct horse battery staple"));
    // The cookie better-auth keeps the session in for five minutes, so that it asks nobody.
    expect(only(jar, "better-auth.session_data")).not.toBe("");
    expect((await call("/api/me", { cookie: jar })).status).toBe(200);

    const reset = await call("/api/auth/reset-password", {
      method: "POST",
      json: { token: await resetToken("robin@example.test"), newPassword: "a wholly new password" },
    });
    expect(reset.status).toBe(200);
    expect((await call("/api/me", { cookie: only(jar, "better-auth.session_token") })).status).toBe(
      403,
    );
    for (const cookie of [jar, other]) {
      expect((await call("/api/me", { cookie })).status).toBe(403);
      const minted = await call("/api/me/tokens", {
        method: "POST",
        cookie,
        json: { name: "stays", scopes: ["admin"] },
      });
      expect(minted.status).toBe(403);
      expect(await (await call("/api/auth/get-session", { cookie })).json()).toBeNull();
    }
    expect((await signIn("robin@example.test", "correct horse battery staple")).status).toBe(401);
    expect((await signIn("robin@example.test", "a wholly new password")).status).toBe(200);
    // Somebody else's sessions are nobody's business but theirs.
    expect((await call("/api/me", { cookie: dawnCookie })).status).toBe(200);
  });

  test("changing the password keeps the browser it was changed in and signs the others out", async () => {
    const other = await signUp("Wren", "wren@example.test");
    const here = cookiesFrom(await signIn("wren@example.test", "correct horse battery staple"));
    const change = (currentPassword: string) =>
      call("/api/auth/change-password", {
        method: "POST",
        cookie: here,
        json: {
          currentPassword,
          newPassword: "another good password",
        },
      });
    const wrong = await change("not the one at all");
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { code: string }).code).toBe("INVALID_PASSWORD");
    expect((await call("/api/me", { cookie: other })).status).toBe(200);

    const changed = await change("correct horse battery staple");
    expect(changed.status).toBe(200);
    expect((await call("/api/me", { cookie: cookiesFrom(changed) })).status).toBe(200);
    expect((await call("/api/me", { cookie: other })).status).toBe(403);
    expect((await call("/api/me", { cookie: here })).status).toBe(403);
  });

  test("a time zone or a language that does not exist is refused", async () => {
    const patch = (json: unknown) => call("/api/me", { method: "PATCH", cookie: dawnCookie, json });
    for (const tz of ["Nowhere/None", "GMT+25", "x"]) {
      expect((await patch({ tz })).status).toBe(422);
    }
    expect((await patch({ locale: "not a language" })).status).toBe(422);
    const ok = await patch({ tz: "Asia/Kolkata", locale: "pt-BR" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ tz: "Asia/Kolkata", locale: "pt-BR" });
  });

  test("workspaces: create makes the creator owner; slugs are unique and validated", async () => {
    const created = await call("/api/workspaces", {
      method: "POST",
      cookie: dawnCookie,
      json: { name: "The Nest" },
    });
    expect(created.status).toBe(201);
    const ws = (await created.json()) as { id: string; slug: string; role: string };
    expect(ws.slug).toBe("the-nest");
    expect(ws.role).toBe("owner");
    const dup = await call("/api/workspaces", {
      method: "POST",
      cookie: dawnCookie,
      json: { name: "Other", slug: "the-nest" },
    });
    expect(dup.status).toBe(409);
    const derived = await call("/api/workspaces", {
      method: "POST",
      cookie: dawnCookie,
      json: { name: "The Nest" },
    });
    expect(derived.status).toBe(201);
    expect(((await derived.json()) as { slug: string }).slug).toBe("the-nest-2");
    const list = (await (await call("/api/workspaces", { cookie: dawnCookie })).json()) as {
      workspaces: Array<{ id: string; role: string }>;
    };
    expect(list.workspaces.map((w) => w.id)).toContain(ws.id);
    expect(list.workspaces).toHaveLength(2);
  });

  test("invites: owner invites by email, preview is public, only the invited email can accept, once", async () => {
    const list = (await (await call("/api/workspaces", { cookie: dawnCookie })).json()) as {
      workspaces: Array<{ id: string; slug: string }>;
    };
    const wsId = list.workspaces.find((w) => w.slug === "the-nest")?.id ?? "";
    const invited = await call(`/api/workspaces/${wsId}/invites`, {
      method: "POST",
      cookie: dawnCookie,
      json: { email: "julius@example.test", role: "admin" },
    });
    expect(invited.status).toBe(201);
    const invite = (await invited.json()) as { accept_url: string; role: string };
    const token = invite.accept_url.split("/invite/")[1] ?? "";
    expect(token.startsWith("inv_")).toBe(true);

    const preview = await call(`/api/invites/${token}`);
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      email: string;
      status: string;
      workspace: { slug: string };
    };
    expect(previewBody.email).toBe("j*****@example.test");
    expect(previewBody.status).toBe("pending");
    expect(previewBody.workspace.slug).toBe("the-nest");

    // The wrong user cannot accept.
    const paigeCookie = await signUp("Paige", "paige@example.test");
    expect(
      (await call(`/api/invites/${token}/accept`, { method: "POST", cookie: paigeCookie })).status,
    ).toBe(403);
    // A member cannot invite.
    const juliusCookie = await signUp("Julius", "julius@example.test");
    const accepted = await call(`/api/invites/${token}/accept`, {
      method: "POST",
      cookie: juliusCookie,
    });
    expect(accepted.status).toBe(200);
    expect(((await accepted.json()) as { role: string }).role).toBe("admin");
    expect(
      (await call(`/api/invites/${token}/accept`, { method: "POST", cookie: juliusCookie })).status,
    ).toBe(409);
    const asMember = await call(`/api/workspaces/${wsId}/invites`, {
      method: "POST",
      cookie: paigeCookie,
      json: { email: "kimi@example.test" },
    });
    expect(asMember.status).toBe(404);
    const juliusList = (await (await call("/api/workspaces", { cookie: juliusCookie })).json()) as {
      workspaces: Array<{ id: string; role: string }>;
    };
    expect(juliusList.workspaces).toEqual([expect.objectContaining({ id: wsId, role: "admin" })]);
    expect(dawnId).not.toBe("");
  });

  test("passkeys: registration options are issued for the instance origin", async () => {
    const res = await call("/api/auth/passkey/generate-register-options", { cookie: dawnCookie });
    expect(res.status).toBe(200);
    const options = (await res.json()) as { rp: { id: string; name: string } };
    expect(options.rp).toEqual({ id: "localhost", name: "Perch" });
  });

  test("generic OIDC (PERCH_OIDC_*): discovery → PKCE → callback → session with a profile row", async () => {
    const callback = await throughProvider(kimi);
    expect(callback.status).toBe(302);
    const me = await call("/api/me", { cookie: cookiesFrom(callback) });
    expect(me.status).toBe(200);
    const body = (await me.json()) as { email: string; handle: string; name: string };
    expect(body.email).toBe("kimi@example.test");
    expect(body.handle).toBe("kimi");
    expect(body.name).toBe("Kimi");
  });
});

describe("single sign-on and an account that is there already", () => {
  const admin: Person = {
    sub: "oidc-admin",
    email: TEST_ADMIN.email,
    email_verified: true,
    name: "Instance Admin",
  };

  async function meOf(cookie: string, app: Booted = booted) {
    const me = await app.app.request(`${BASE}/api/me`, { headers: { cookie } });
    return (await me.json()) as { id: string };
  }

  async function signIn(app: Booted): Promise<string> {
    const res = await app.app.request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: TEST_ADMIN.email, password: TEST_ADMIN.password }),
    });
    expect(res.status).toBe(200);
    return cookiesFrom(res);
  }

  const oidcEnv = () => ({
    PERCH_OIDC_ISSUER: oidc.issuer.url ?? "",
    PERCH_OIDC_CLIENT_ID: "perch",
    PERCH_OIDC_CLIENT_SECRET: "perch-secret",
  });

  test("is refused with a reason on Perch's own page, until its owner connects the two", async () => {
    const refused = await throughProvider(admin);
    expect(refused.headers.get("location")).toBe("/sign-in?error=account_not_linked");
    expect(cookiesFrom(refused)).not.toContain("session_token");

    const password = await signIn(booted);
    const linked = await throughProvider(admin, { cookie: password });
    expect(linked.headers.get("location")).toBe("/");

    const signedIn = await throughProvider(admin);
    expect(signedIn.headers.get("location")).toBe("/");
    expect((await meOf(cookiesFrom(signedIn))).id).toBe((await meOf(password)).id);
  });

  test("a provider that vouches for no address is connected by the owner, and by nobody else", async () => {
    const app = await bootTestApp({ ...oidcEnv(), PERCH_OIDC_LINK_BY_EMAIL: "on" });
    // Entra ID leaves the claim out, and Keycloak says false until somebody clicks a link in a mail.
    const unverified = { ...admin, email_verified: false };
    try {
      const password = await signIn(app);
      const linked = await throughProvider(unverified, { app, cookie: password });
      expect(linked.headers.get("location")).toBe("/");
      const signedIn = await throughProvider(unverified, { app });
      expect(signedIn.headers.get("location")).toBe("/");
      expect((await meOf(cookiesFrom(signedIn), app)).id).toBe((await meOf(password, app)).id);
      // Who only claims the address is still not let in by it.
      const claims = await throughProvider({ ...unverified, sub: "oidc-claims" }, { app });
      expect(claims.headers.get("location")).toBe("/sign-in?error=account_not_linked");
    } finally {
      await app.close();
    }
  }, 60_000);

  test("a way back that is too old ends on Perch's own page", async () => {
    const stale = await call("/api/auth/callback/oidc?code=x&state=gone");
    expect(stale.headers.get("location")).toBe("/sign-in?error=state_mismatch");
  });

  test("somebody else's address cannot be connected", async () => {
    const other = { ...admin, sub: "oidc-other", email: "other@example.test" };
    const refused = await throughProvider(other, { cookie: await signIn(booted) });
    expect(refused.headers.get("location")).toContain("/settings/security?error=");
  });

  test("an instance that trusts its provider joins them by an address the provider vouches for", async () => {
    const app = await bootTestApp({ ...oidcEnv(), PERCH_OIDC_LINK_BY_EMAIL: "on" });
    try {
      const unverified = await throughProvider({ ...admin, email_verified: false }, { app });
      expect(unverified.headers.get("location")).toBe("/sign-in?error=account_not_linked");
      const joined = await throughProvider(admin, { app });
      expect(joined.headers.get("location")).toBe("/");
      const mine = await meOf(cookiesFrom(joined), app);
      expect(mine.id).toBe((await meOf(await signIn(app), app)).id);
    } finally {
      await app.close();
    }
  }, 60_000);

  test("before setup nobody comes in through the provider either", async () => {
    const app = await bootTestApp(oidcEnv(), { setup: false });
    try {
      const start = await app.app.request(`${BASE}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ provider: "oidc", callbackURL: "/" }),
      });
      expect(start.status).toBe(403);
      const callback = await app.app.request(`${BASE}/api/auth/callback/oidc?code=x&state=y`);
      expect(callback.status).toBe(403);
      for (const res of [start, callback]) {
        const body = errorResponseSchema.parse(await res.json());
        expect(body.error.details?.reason).toBe("setup_required");
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe("a database that went away takes no token to the log (spec §1.6)", () => {
  test("neither the reset link's nor the session's, in Perch's lines or beside them", async () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const app = await bootTestApp(
      { PERCH_LOG_LEVEL: "info" },
      { log: createLogger({ level: "info", destination }) },
    );
    const printed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const signedIn = await app.app.request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ email: TEST_ADMIN.email, password: TEST_ADMIN.password }),
      });
      // Without the cached copy, which is what a cookie older than five minutes is like.
      const cookie = cookiesFrom(signedIn)
        .split("; ")
        .filter((one) => one.startsWith("better-auth.session_token="))
        .join("; ");
      const session = decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0] ?? "";
      expect(session.length).toBeGreaterThan(16);
      await app.db.close();
      const reset = await app.app.request(`${BASE}/api/auth/reset-password`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ token: "TheTokenInTheMail", newPassword: "a new long passphrase" }),
      });
      expect(reset.status).toBe(500);
      const me = await app.app.request(`${BASE}/api/me`, { headers: { cookie } });
      expect(me.status).toBe(500);
      const written = lines.join("") + JSON.stringify(printed.mock.calls.map((c) => c.map(String)));
      expect(written).toContain("Failed query");
      expect(written).not.toContain("TheTokenInTheMail");
      expect(written).not.toContain(session);
      expect(printed).not.toHaveBeenCalled();
    } finally {
      printed.mockRestore();
      await app.close().catch(() => undefined);
    }
  }, 60_000);
});
