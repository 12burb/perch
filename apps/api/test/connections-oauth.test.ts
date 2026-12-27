import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { type ConnectionMetadata, schema } from "@perch/db";
import type { BusEvent } from "@perch/events";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { createLogger, silentLogger } from "../src/logging.ts";
import { getConnection, insertConnection } from "../src/repos/connections.ts";
import { listItems } from "../src/repos/inbox.ts";
import { insertOutboundWebhook } from "../src/repos/outbound-webhooks.ts";
import { insertMembership } from "../src/repos/workspaces.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { ConnectionsService } from "../src/services/connections.ts";
import { OUTBOUND_QUEUE } from "../src/services/outbound-webhooks.ts";
import { removeMember } from "../src/services/workspaces.ts";
import { bootTestApp } from "../src/testing.ts";
import { generateAppKey } from "./fixtures/github.ts";

/**
 * The OAuth lanes, hardened (ADR-0173; spec §3.5):
 *
 * - a callback finishes only for the person who started it, on the provider it was started for;
 * - the workspace's registered app — and its secret — is only ever used with the manifest's own MCP
 *   server, never with one a member typed;
 * - discovery refuses a document that describes some other resource or issuer;
 * - an MCP-lane connection refreshes, with the client a server registered for it, one refresh at a
 *   time, and a refresh token another process already spent is not a dead connection;
 * - disconnecting hands the tokens back to the provider.
 *
 * Two stand-in providers on this machine: `home`, which the connector's manifest names, and
 * `elsewhere`, a server a member types in themselves.
 */

type Seen = {
  method: string;
  path: string;
  authorization: string | null;
  form: URLSearchParams | null;
  body: string;
};

type Knobs = {
  expiresIn: number;
  prmResource?: string | undefined;
  issuer?: string | undefined;
  tokenEndpoint?: string | undefined;
  /** A server that registers nobody and takes no metadata document. */
  closed?: boolean | undefined;
  revokeStatus: number;
};

type Provider = {
  origin: string;
  seen: Seen[];
  knobs: Knobs;
  stop: () => void;
};

/** A provider: an MCP server's metadata, an authorization server, and a REST API. */
function standIn(): Provider {
  const seen: Seen[] = [];
  const knobs: Knobs = { expiresIn: 3600, revokeStatus: 200 };
  const live = new Set<string>();
  let minted = 0;
  let registered = 0;
  const mint = () => {
    minted += 1;
    live.add(`refresh-${minted}`);
    return Response.json({
      access_token: `access-${minted}`,
      refresh_token: `refresh-${minted}`,
      token_type: "Bearer",
      expires_in: knobs.expiresIn,
      scope: "read",
    });
  };
  let port = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      const origin = `http://127.0.0.1:${port}`;
      const body = await request.text();
      const form = (request.headers.get("content-type") ?? "").includes("x-www-form-urlencoded")
        ? new URLSearchParams(body)
        : null;
      seen.push({
        method: request.method,
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        form,
        body,
      });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: knobs.prmResource ?? `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["read"],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: knobs.issuer ?? origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: knobs.tokenEndpoint ?? `${origin}/token`,
          ...(knobs.closed ? {} : { registration_endpoint: `${origin}/register` }),
          revocation_endpoint: `${origin}/revoke`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register" && request.method === "POST") {
        registered += 1;
        return Response.json({
          client_id: `dcr-${registered}`,
          client_secret: `dcr-secret-${registered}`,
        });
      }
      if (url.pathname === "/token" && request.method === "POST") {
        if (form?.get("grant_type") === "authorization_code") return mint();
        if (form?.get("grant_type") === "refresh_token") {
          const presented = form.get("refresh_token") ?? "";
          if (!live.has(presented)) {
            // A refresh token spent already. Answered late, so the refresh that spent it has
            // landed by the time this refusal arrives — the order a real race usually ends in.
            await Bun.sleep(300);
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          live.delete(presented);
          await Bun.sleep(100);
          return mint();
        }
      }
      if (url.pathname === "/revoke") return new Response(null, { status: knobs.revokeStatus });
      if (url.pathname === "/whoami" || url.pathname === "/user") {
        return Response.json({ login: "ada-at-provider" });
      }
      if (url.pathname === "/login/oauth/access_token") {
        return Response.json({ access_token: "gh-access", token_type: "bearer", scope: "repo" });
      }
      if (url.pathname.startsWith("/applications/") && request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  port = server.port ?? 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    knobs,
    stop: () => server.stop(true),
  };
}

let booted: Booted;
let running: RunningServer;
let base = "";
let dir = "";
let home: Provider;
let elsewhere: Provider;
const created: BusEvent<"connection.created">[] = [];

beforeAll(async () => {
  home = standIn();
  elsewhere = standIn();
  // Two connectors that exist only as files: one whose MCP server is `home`, and a GitHub whose
  // OAuth app and API are `home` too (a file with a built-in's id replaces it).
  dir = mkdtempSync(join(tmpdir(), "perch-oauth-"));
  mkdirSync(join(dir, "acme-mcp"));
  writeFileSync(
    join(dir, "acme-mcp", "manifest.yaml"),
    `id: acme-mcp
name: Acme MCP
auth:
  - mcp_oauth
  - token
api_base: ${home.origin}
test_path: /whoami
mcp_url: ${home.origin}/mcp
`,
  );
  mkdirSync(join(dir, "github"));
  writeFileSync(
    join(dir, "github", "manifest.yaml"),
    `id: github
name: GitHub
auth:
  - oauth2
  - token
api_base: ${home.origin}
test_path: /user
account_field: login
oauth:
  authorize_url: ${home.origin}/login/oauth/authorize
  token_url: ${home.origin}/login/oauth/access_token
  scopes:
    - repo
  scope_separator: " "
  refresh: false
`,
  );
  booted = await bootTestApp({ PERCH_CONNECTORS_DIR: dir });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  booted.bus.subscribe("connection.created", (event) => {
    created.push(event);
  });
}, 60_000);

afterAll(async () => {
  await running.stop();
  home.stop();
  elsewhere.stop();
  rmSync(dir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
    redirect: "manual",
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, text, body, location: res.headers.get("location") ?? "" };
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await call("/api/me", cookie)) as { body: { id: string } };
  return { cookie, id: me.body.id };
}

type Started = { url: string; state: string; lane?: string };
type ConnectionBody = { id: string; provider: string; kind: string };

function tokenCalls(provider: Provider): Seen[] {
  return provider.seen.filter((one) => one.path === "/token");
}

function basic(id: string, secret: string): string {
  return `Basic ${btoa(`${id}:${secret}`)}`;
}

describe("OAuth hardening (ADR-0173)", () => {
  let ada = { cookie: "", id: "" };
  let bo = { cookie: "", id: "" };
  let ws = "";
  let adaConnection = "";
  /** The client the stand-in registered for Ada's connection, and the secret it issued with it. */
  let adaClient = { id: "", secret: "" };

  beforeAll(async () => {
    const stamp = Date.now();
    ada = await signUp("Ada", `ada-oauth-${stamp}@perch.test`);
    bo = await signUp("Bo", `bo-oauth-${stamp}@perch.test`);
    ws = (
      (await call("/api/workspaces", ada.cookie, {
        method: "POST",
        json: { name: "OAuth Nest" },
      })) as { body: { id: string } }
    ).body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, ada.cookie, {
      method: "POST",
      json: { email: `bo-oauth-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    await call(`/api/invites/${token}/accept`, bo.cookie, { method: "POST" });
  }, 60_000);

  async function start(who: { cookie: string }, json: Record<string, unknown>) {
    const res = (await call(`/api/workspaces/${ws}/connections/start`, who.cookie, {
      method: "POST",
      json,
    })) as { status: number; body: Started };
    return res;
  }

  async function mine(who: { cookie: string }, provider: string): Promise<ConnectionBody[]> {
    const list = (await call(`/api/workspaces/${ws}/connections`, who.cookie)) as {
      body: { connections: ConnectionBody[] };
    };
    return list.body.connections.filter((one) => one.provider === provider);
  }

  test("a callback in somebody else's browser attaches nothing, and spends the state", async () => {
    const started = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    expect(started.status).toBe(200);
    const before = tokenCalls(home).length;

    // Ada's authorize link finishes in Bo's browser: refused, and the code is never traded.
    const hijacked = await call(
      `/api/connect/callback/acme-mcp?code=bo-code&state=${encodeURIComponent(started.body.state)}`,
      bo.cookie,
    );
    expect(hijacked.status).toBe(302);
    expect(hijacked.location).toContain("error=");
    // Which workspace it was started in is for the person who started it.
    expect(hijacked.location).not.toContain(ws);
    expect(tokenCalls(home).length).toBe(before);
    expect(await mine(ada, "acme-mcp")).toEqual([]);
    expect(await mine(bo, "acme-mcp")).toEqual([]);

    // The state was spent by the refusal: Ada cannot finish on it either.
    const again = await call(
      `/api/connect/callback/acme-mcp?code=ada-code&state=${encodeURIComponent(started.body.state)}`,
      ada.cookie,
    );
    expect(again.location).toContain("error=");
    expect(await mine(ada, "acme-mcp")).toEqual([]);
  }, 60_000);

  test("a callback with no Perch session, or on another provider's path, is refused", async () => {
    const anonymous = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    const signedOut = await call(
      `/api/connect/callback/acme-mcp?code=c&state=${encodeURIComponent(anonymous.body.state)}`,
      "",
    );
    expect(signedOut.location).toContain("error=");

    const crossed = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    const wrongPath = await call(
      `/api/connect/callback/clerk?code=c&state=${encodeURIComponent(crossed.body.state)}`,
      ada.cookie,
    );
    expect(wrongPath.location).toContain("error=");
    expect(new URL(wrongPath.location).searchParams.get("workspace")).toBe(ws);
    expect(decodeURIComponent(wrongPath.location)).toContain("another service");
    expect(await mine(ada, "acme-mcp")).toEqual([]);
  }, 60_000);

  test("a provider that refuses is said in the workspace it was started in", async () => {
    const started = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    const refused = await call(
      `/api/connect/callback/acme-mcp?error=access_denied&state=${encodeURIComponent(started.body.state)}`,
      ada.cookie,
    );
    const told = new URL(refused.location).searchParams;
    expect([told.get("error"), told.get("workspace")]).toEqual(["access_denied", ws]);
  }, 60_000);

  test("somebody who has left the workspace since cannot finish connecting to it (ADR-0199)", async () => {
    const cy = await signUp("Cy", `cy-oauth-${Date.now()}@perch.test`);
    await insertMembership(booted.db.db, { workspaceId: ws, userId: cy.id, role: "admin" });
    const started = await start(cy, { provider: "acme-mcp", lane: "mcp", owner_type: "workspace" });
    expect(started.status).toBe(200);
    expect(
      (await call(`/api/workspaces/${ws}/members/${cy.id}`, ada.cookie, { method: "DELETE" }))
        .status,
    ).toBe(204);
    const before = tokenCalls(home).length;
    const late = await call(
      `/api/connect/callback/acme-mcp?code=cy-code&state=${encodeURIComponent(started.body.state)}`,
      cy.cookie,
    );
    expect(late.location).toContain("error=");
    expect(tokenCalls(home).length).toBe(before);
    expect(await mine(ada, "acme-mcp")).toEqual([]);
  }, 60_000);

  test("the starter finishes, and the audit actor is the starter", async () => {
    // Tokens that are already within the refresh window, so the next use refreshes.
    home.knobs.expiresIn = 30;
    const started = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    expect(started.body.lane).toBe("dcr");
    const back = await call(
      `/api/connect/callback/acme-mcp?code=ada-code&state=${encodeURIComponent(started.body.state)}`,
      ada.cookie,
    );
    expect(back.location).toContain("connected=acme-mcp");
    // The browser may have another workspace open by now, so it is told which one this was for.
    expect(new URL(back.location).searchParams.get("workspace")).toBe(ws);
    const [row] = await mine(ada, "acme-mcp");
    adaConnection = row?.id ?? "";
    expect(row?.kind).toBe("mcp_oauth");
    const event = created.find((one) => one.payload.connectionId === adaConnection);
    expect(event?.actor).toEqual({ type: "user", id: ada.id });
    // What was stored: the server the manifest names, the resource, and where to revoke.
    const stored = await getConnection(booted.db.db, adaConnection);
    expect(stored?.metadata).toMatchObject({
      lane: "dcr",
      resource: `${home.origin}/mcp`,
      revocationEndpoint: `${home.origin}/revoke`,
    });
    expect(stored?.metadata.mcpUrl).toBeUndefined();
    const clientId = stored?.metadata.clientId ?? "";
    expect(clientId).toMatch(/^dcr-\d+$/);
    adaClient = { id: clientId, secret: clientId.replace("dcr-", "dcr-secret-") };
  }, 60_000);

  test("an MCP-lane connection refreshes with its own client, once for concurrent callers", async () => {
    const row = await getConnection(booted.db.db, adaConnection);
    if (!row) throw new Error("the connection went missing");
    const before = tokenCalls(home).filter(
      (one) => one.form?.get("grant_type") === "refresh_token",
    );
    const [one, two] = await Promise.all([
      booted.connections.tokenFor(row),
      booted.connections.tokenFor(row),
    ]);
    const refreshes = tokenCalls(home)
      .filter((call) => call.form?.get("grant_type") === "refresh_token")
      .slice(before.length);
    // One upstream refresh for both callers, and both got its token.
    expect(refreshes).toHaveLength(1);
    expect(one).toBe(two);
    expect(one).not.toBe("access-1");
    const refresh = refreshes[0];
    // The client the server registered for this connection, with its own sealed secret, and the
    // resource the token is for (RFC 8707).
    expect(refresh?.form?.get("client_id")).toBe(adaClient.id);
    expect(refresh?.authorization).toBe(basic(adaClient.id, adaClient.secret));
    expect(refresh?.form?.get("resource")).toBe(`${home.origin}/mcp`);
    expect((await getConnection(booted.db.db, adaConnection))?.status).toBe("active");
  }, 60_000);

  test("a refresh token another api process already spent is not a dead connection", async () => {
    const row = await getConnection(booted.db.db, adaConnection);
    if (!row) throw new Error("the connection went missing");
    // A second api process: same database, same vault, its own memory.
    const other = new ConnectionsService({
      db: booted.db.db,
      bus: booted.bus,
      vault: booted.vault,
      log: silentLogger(),
      publicUrl: booted.env.publicUrl,
      connectorsDir: dir,
      outbound: { allowPrivate: true },
    });
    const refreshes = () =>
      tokenCalls(home).filter((one) => one.form?.get("grant_type") === "refresh_token").length;
    const before = refreshes();
    const [one, two] = await Promise.all([booted.connections.tokenFor(row), other.tokenFor(row)]);
    // Both processes spent the same refresh token upstream: one was refused for it.
    expect(refreshes() - before).toBe(2);
    // The refused one used what the other stored, and the connection still works.
    expect(one).toBe(two);
    const after = await getConnection(booted.db.db, adaConnection);
    expect(after?.status).toBe("active");
  }, 60_000);

  test("a member's own MCP server never gets the workspace's registered app or its secret", async () => {
    const registered = await call(`/api/workspaces/${ws}/oauth-clients`, ada.cookie, {
      method: "POST",
      json: {
        provider: "acme-mcp",
        client_id: "workspace-app",
        client_secret: "workspace-app-secret",
      },
    });
    expect(registered.status).toBe(201);

    const typed = `${elsewhere.origin}/mcp`;
    const started = await start(bo, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(started.status).toBe(200);
    expect(started.body.lane).not.toBe("pre_registered");
    expect(new URL(started.body.url).searchParams.get("client_id")).not.toBe("workspace-app");
    const back = await call(
      `/api/connect/callback/acme-mcp?code=bo-code&state=${encodeURIComponent(started.body.state)}`,
      bo.cookie,
    );
    expect(back.location).toContain("connected=acme-mcp");
    for (const one of elsewhere.seen) {
      expect(one.authorization ?? "").not.toContain(btoa("workspace-app:workspace-app-secret"));
      expect(one.body).not.toContain("workspace-app");
    }
    // The typed server is the one kept, not whatever a metadata document called itself.
    const [row] = await mine(bo, "acme-mcp");
    const stored = await getConnection(booted.db.db, row?.id ?? "");
    expect(stored?.metadata.mcpUrl).toBe(typed);
    expect(stored?.metadata.lane).toBe("dcr");

    // The manifest's own server does get the workspace's app: that is what it was registered for.
    const own = await start(ada, { provider: "acme-mcp", lane: "mcp" });
    expect(own.body.lane).toBe("pre_registered");
    const ownBack = await call(
      `/api/connect/callback/acme-mcp?code=ada-code&state=${encodeURIComponent(own.body.state)}`,
      ada.cookie,
    );
    expect(ownBack.location).toContain("connected=acme-mcp");
    expect(tokenCalls(home).at(-1)?.authorization).toBe(
      basic("workspace-app", "workspace-app-secret"),
    );
  }, 60_000);

  test("discovery refuses a document for another resource, another issuer, or plain http", async () => {
    const typed = `${elsewhere.origin}/mcp`;
    elsewhere.knobs.prmResource = "https://other.example/mcp";
    const otherResource = await start(bo, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(otherResource.status).toBe(422);
    elsewhere.knobs.prmResource = undefined;

    elsewhere.knobs.issuer = "https://other.example";
    const otherIssuer = await start(bo, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(otherIssuer.status).toBe(422);
    elsewhere.knobs.issuer = undefined;

    elsewhere.knobs.tokenEndpoint = "http://tokens.example/token";
    const plainHttp = await start(bo, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(plainHttp.status).toBe(422);
    elsewhere.knobs.tokenEndpoint = undefined;
  }, 60_000);

  test("an address with parameters is signed in to, and is what is called afterwards", async () => {
    const typed = `${elsewhere.origin}/mcp?project_ref=nest&read_only=true`;
    const cy = await signUp("Cy", `cy-narrow-${Date.now()}@perch.test`);
    await insertMembership(booted.db.db, { workspaceId: ws, userId: cy.id, role: "member" });
    const started = await start(cy, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(started.status).toBe(200);
    // The token is asked for as the server's own document spells it.
    expect(new URL(started.body.url).searchParams.get("resource")).toBe(`${elsewhere.origin}/mcp`);
    const back = await call(
      `/api/connect/callback/acme-mcp?code=c&state=${encodeURIComponent(started.body.state)}`,
      cy.cookie,
    );
    expect(back.location).toContain("connected=acme-mcp");
    const [row] = await mine(cy, "acme-mcp");
    expect((await getConnection(booted.db.db, row?.id ?? ""))?.metadata.mcpUrl).toBe(typed);
  }, 60_000);

  test("a server that lets nobody in says what to do about it", async () => {
    elsewhere.knobs.closed = true;
    const typed = `${elsewhere.origin}/mcp`;
    const refused = await start(bo, { provider: "acme-mcp", lane: "mcp", mcp_url: typed });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("register an app or paste a token");
    elsewhere.knobs.closed = undefined;
  }, 60_000);

  test("disconnecting hands the refresh token back to the provider", async () => {
    const stored = await getConnection(booted.db.db, adaConnection);
    if (!stored) throw new Error("the connection went missing");
    const before = home.seen.filter((one) => one.path === "/revoke").length;
    const gone = await call(`/api/workspaces/${ws}/connections/${adaConnection}`, ada.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    const revoked = home.seen.filter((one) => one.path === "/revoke").slice(before);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.form?.get("token")).toMatch(/^refresh-\d+$/);
    expect(revoked[0]?.form?.get("token_type_hint")).toBe("refresh_token");
    expect(revoked[0]?.authorization).toBe(basic(adaClient.id, adaClient.secret));
    expect(await getConnection(booted.db.db, adaConnection)).toBeNull();
  }, 60_000);

  test("a provider that will not take the token back does not keep the connection", async () => {
    home.knobs.revokeStatus = 503;
    const [row] = (await mine(ada, "acme-mcp")).filter((one) => one.id !== adaConnection);
    expect(row).toBeDefined();
    const gone = await call(`/api/workspaces/${ws}/connections/${row?.id}`, ada.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    expect(await getConnection(booted.db.db, row?.id ?? "")).toBeNull();
    home.knobs.revokeStatus = 200;
  }, 60_000);

  test("a GitHub OAuth-app connection deletes its grant when it is disconnected", async () => {
    const app = await call(`/api/workspaces/${ws}/oauth-clients`, ada.cookie, {
      method: "POST",
      json: { provider: "github", client_id: "gh-app", client_secret: "gh-secret" },
    });
    expect(app.status).toBe(201);
    const started = await start(ada, { provider: "github", lane: "oauth2" });
    expect(started.status).toBe(200);
    const back = await call(
      `/api/connect/callback/github?code=gh-code&state=${encodeURIComponent(started.body.state)}`,
      ada.cookie,
    );
    expect(back.location).toContain("connected=github");
    const [row] = await mine(ada, "github");
    const gone = await call(`/api/workspaces/${ws}/connections/${row?.id}`, ada.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    const deleted = home.seen.filter((one) => one.method === "DELETE");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.path).toBe("/applications/gh-app/grant");
    expect(deleted[0]?.authorization).toBe(basic("gh-app", "gh-secret"));
    expect(JSON.parse(deleted[0]?.body ?? "{}")).toEqual({ access_token: "gh-access" });
  }, 60_000);
});

/**
 * What a connection's state says (ADR-0222): refused when the provider refused, not reached when it
 * could not be asked, active again when it works. The connectors are the ones that ship and every
 * request goes to a stand-in in here, so what is asserted is the request each provider would get.
 */
describe("a connection's state is what the provider said", () => {
  type Sent = { method: string; url: URL; authorization: string | null; body: string };
  type Answer = (sent: Sent) => Response | Promise<Response>;
  const appKey = generateAppKey();
  let userId = "";
  let una = "";
  let ws = "";

  beforeAll(async () => {
    const who = await signUp("Una", `una-state-${Date.now()}@perch.test`);
    userId = who.id;
    una = who.cookie;
    ws = (
      (await call("/api/workspaces", who.cookie, {
        method: "POST",
        json: { name: "State Nest" },
      })) as { body: { id: string } }
    ).body.id;
  }, 60_000);

  /** Perch's connections, with `answer` in place of every provider, and the log it writes. */
  function perch(answer: Answer) {
    const sent: Sent[] = [];
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const service = new ConnectionsService({
      db: booted.db.db,
      bus: booted.bus,
      vault: booted.vault,
      log: createLogger({ level: "warn", destination }),
      publicUrl: "https://perch.example.test",
      outbound: { allowPrivate: true },
      fetch: async (input, init) => {
        const request = new Request(input, init as RequestInit);
        const one = {
          method: request.method,
          url: new URL(request.url),
          authorization: request.headers.get("authorization"),
          body: await request.text(),
        };
        sent.push(one);
        return await answer(one);
      },
    });
    return { service, sent, log: () => lines.join("") };
  }

  const by = { actor: { type: "user" as const, id: "" }, meta: {} };
  const paste = (service: ConnectionsService, provider: string, token: string) =>
    service.addToken({ workspaceId: ws, userId, provider, token, ownerType: "user", by });
  const read = async (id: string) => {
    const row = await getConnection(booted.db.db, id);
    if (!row) throw new Error("the connection went missing");
    return row;
  };
  const count = async () => (await booted.connections.connections(ws, userId)).length;

  /** A row as a sign-in left it, a while ago. */
  async function signedIn(values: {
    provider: string;
    kind: "oauth2" | "mcp_oauth";
    pair: Record<string, string>;
    expiresInMs?: number;
    metadata?: ConnectionMetadata;
  }) {
    return await insertConnection(booted.db.db, {
      workspaceId: ws,
      ownerType: "user",
      ownerId: userId,
      provider: values.provider,
      kind: values.kind,
      ciphertext: await booted.vault.encrypt(JSON.stringify(values.pair), `connection:${ws}`),
      scopes: [],
      expiresAt:
        values.expiresInMs === undefined ? null : new Date(Date.now() + values.expiresInMs),
      metadata: values.metadata ?? {},
    });
  }

  test("a token with a character no request can carry is refused before there is one", async () => {
    const before = await count();
    for (const token of ["github_pat_11AAAA_sec\nret", "github_pat_11AAAA_sec\u200bret"]) {
      const { service, sent, log } = perch(() => Response.json({ login: "ada" }));
      const refused = await paste(service, "github", token).catch((error: unknown) => error);
      expect(refused).toMatchObject({ status: 422 });
      expect(String(refused)).not.toContain("11AAAA");
      expect(log()).not.toContain("11AAAA");
      expect(sent).toEqual([]);
    }
    expect(await count()).toBe(before);
  }, 30_000);

  test("Slack's no comes with a 200, and is a no", async () => {
    const before = await count();
    const { service, sent } = perch(() => Response.json({ ok: false, error: "invalid_auth" }));
    await expect(paste(service, "slack", "xoxb-revoked-last-week")).rejects.toThrow(/invalid_auth/);
    expect(await count()).toBe(before);
    expect(sent.map((one) => one.url.href)).toEqual(["https://slack.com/api/auth.test"]);

    let answer: Record<string, unknown> = { ok: true, user: "perchbot" };
    const working = perch(() => Response.json(answer));
    const row = await paste(working.service, "slack", "xoxb-good");
    expect(row.metadata.account).toBe("perchbot");
    // Slack being unwell is not Slack refusing the token, and does not take a refusal back.
    const unwell = async () => {
      answer = { ok: false, error: "internal_error" };
      await expect(working.service.test(await read(row.id))).rejects.toThrow();
      return (await read(row.id)).status;
    };
    expect(await unwell()).toBe("unreachable");
    answer = { ok: false, error: "token_revoked" };
    await expect(working.service.test(await read(row.id))).rejects.toThrow(/token_revoked/);
    expect((await read(row.id)).status).toBe("invalid");
    expect(await unwell()).toBe("invalid");
    answer = { ok: true, user: "perchbot" };
    await working.service.test(await read(row.id));
    expect((await read(row.id)).status).toBe("active");
  }, 30_000);

  test("a Discord bot token goes out behind Bot", async () => {
    const { service } = perch((one) =>
      one.authorization === "Bot MTk4.bot-token"
        ? Response.json({ username: "perch-bot" })
        : Response.json({ message: "401: Unauthorized" }, { status: 401 }),
    );
    const row = await paste(service, "discord", "MTk4.bot-token");
    expect(row.metadata.account).toBe("perch-bot");
  }, 30_000);

  test("a provider with no test call is asked nothing, and is said to have none", async () => {
    const { service, sent } = perch(() => {
      throw new Error("nobody was to be called");
    });
    const row = await paste(service, "linear", "lin_api_1234567890");
    expect(sent).toEqual([]);
    expect(row.status).toBe("active");
    expect(service.view(row).testable).toBe(false);
    await expect(service.test(row)).rejects.toMatchObject({ status: 422 });
    expect(service.view({ ...row, provider: "github" }).testable).toBe(true);
  }, 30_000);

  /** An app installed on an organization, as `POST .../connections` makes one. */
  const install = async (service: ConnectionsService) =>
    await service.addGitHubApp({
      workspaceId: ws,
      userId,
      provider: "github",
      appId: "424242",
      privateKey: await appKey,
      installationId: "77",
      ownerType: "user",
      by,
    });
  /** GitHub as an app sees it: no user behind an installation token, and `mint` for the rest. */
  const github = (mint: () => Response): Answer =>
    function answer({ url, method }) {
      if (url.pathname.endsWith("/access_tokens")) return mint();
      if (method === "GET" && url.pathname === "/app/installations/77") {
        return Response.json({ account: { login: "acme-org" } });
      }
      return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    };
  const minted = () => Response.json({ token: "ghs_minted", expires_at: null }, { status: 201 });

  test("an app connection that can mint works, and is its installation's", async () => {
    const { service } = perch(github(minted));
    const row = await install(service);
    expect(row.metadata.account).toBe("acme-org");
    expect(await service.test(row)).toEqual({ account: "acme-org", scopes: [] });
    expect((await read(row.id)).status).toBe("active");
  }, 30_000);

  test("an app is refused by a no, not by a line that dropped, and works again when it does", async () => {
    let mint: () => Response = minted;
    const { service } = perch(github(() => mint()));
    const row = await install(service);
    const state = async (now: () => Response) => {
      mint = now;
      await service.tokenFor(await read(row.id)).catch(() => undefined);
      return (await read(row.id)).status;
    };
    const dropped = () => {
      throw new Error("ECONNRESET");
    };
    expect(await state(dropped)).toBe("unreachable");
    expect(await state(minted)).toBe("active");
    const tooMany = () =>
      Response.json({ message: "slow down" }, { status: 403, headers: { "retry-after": "60" } });
    expect(await state(tooMany)).toBe("unreachable");
    expect(await state(() => new Response("gone", { status: 404 }))).toBe("invalid");
    expect(await state(dropped)).toBe("invalid");
    expect(await state(minted)).toBe("active");
  }, 30_000);

  test("a token endpoint that is down is not a refusal, and a session gets the connection anyway", async () => {
    let answer: () => Response = () => new Response("down", { status: 503 });
    const { service } = perch(() => answer());
    const due = (expiresInMs: number) =>
      signedIn({
        provider: "supabase",
        kind: "mcp_oauth",
        pair: { access: "old", refresh: "refresh-1" },
        expiresInMs,
        metadata: { clientId: "c", lane: "cimd", tokenEndpoint: "https://auth.example.test/token" },
      });
    const row = await due(-1_000);
    await expect(service.tokenFor(row)).rejects.toThrow(/503/);
    expect((await read(row.id)).status).toBe("unreachable");
    // A token with some life left in it is used for as long as it has.
    expect(await service.tokenFor(await due(30_000))).toBe("old");

    const sessionId = crypto.randomUUID();
    await booted.mcp.grantSession({ workspaceId: ws, userId, sessionId });
    expect((await service.grants(row.id)).map((one) => one.subjectId)).toEqual([sessionId]);

    answer = () => Response.json({ access_token: "new", expires_in: 3600 });
    expect(await service.tokenFor(await read(row.id))).toBe("new");
    expect((await read(row.id)).status).toBe("active");

    // Atlassian and GitHub each say no their own way.
    for (const no of [
      () => Response.json({ error: "invalid_grant" }, { status: 403 }),
      () => Response.json({ error: "bad_refresh_token" }),
    ]) {
      answer = no;
      const refused = await due(-1_000);
      await expect(service.tokenFor(refused)).rejects.toThrow(/invalid_grant|bad_refresh_token/);
      expect((await read(refused.id)).status).toBe("invalid");
    }
  }, 30_000);

  test("a sign-in that ran out with nothing to renew it is said to have", async () => {
    const { service, sent } = perch(() => Response.json({}));
    const row = await signedIn({
      provider: "netlify",
      kind: "oauth2",
      pair: { access: "yesterday" },
      expiresInMs: -1_000,
    });
    await expect(service.tokenFor(row)).rejects.toThrow(/run out/);
    expect((await read(row.id)).status).toBe("expired");
    expect(sent).toEqual([]);
  }, 30_000);

  test("one that has to be connected again is told of once, to those it belongs to", async () => {
    const heard: { id: string; error: string; topics: string[] }[] = [];
    const stop = booted.bus.subscribe("connection.failed", (event) => {
      const { connectionId: id, error } = event.payload;
      heard.push({ id, error, topics: event.topics });
    });
    let answer: () => Response = () => Response.json({ login: "ada" });
    const { service } = perch(() => answer());
    const add = (ownerType: "user" | "workspace") =>
      service.addToken({
        workspaceId: ws,
        userId,
        provider: "github",
        token: "ghp_shared",
        ownerType,
        by,
      });
    const shared = await add("workspace");
    const own = await add("user");
    const { db } = booted.db;
    const endpoint = await insertOutboundWebhook(db, {
      workspaceId: ws,
      url: "https://hooks.example.com/perch",
      events: ["connection.failed"],
      ciphertext: new Uint8Array([1]),
      createdBy: userId,
    });
    const ask = async (id: string, now: () => Response) => {
      answer = now;
      await service.test(await read(id)).catch(() => undefined);
    };
    const down = () => new Response("down", { status: 503 });
    const no = () => Response.json({ message: "Bad credentials" }, { status: 401 });
    // A provider that is down has said nothing about it.
    await ask(shared.id, down);
    // Two that hear the no at the same moment are one thing that happened.
    const row = await read(shared.id);
    answer = no;
    await Promise.allSettled([service.test(row), service.test(row)]);
    await ask(shared.id, no);
    await ask(own.id, no);
    const ran = await signedIn({
      provider: "netlify",
      kind: "oauth2",
      pair: { access: "yesterday" },
      expiresInMs: -1_000,
    });
    await service.tokenFor(ran).catch(() => undefined);
    await service.tokenFor(await read(ran.id)).catch(() => undefined);
    stop();
    const refused = "the provider refused it";
    expect(heard).toEqual([
      { id: shared.id, error: refused, topics: [`ws:${ws}`] },
      { id: own.id, error: refused, topics: [`inbox:${userId}`] },
      {
        id: ran.id,
        error: "it has run out and cannot be renewed",
        topics: [`inbox:${userId}`],
      },
    ]);
    // Once in the audit log for each, once for the endpoint that asked, and that only of the shared one.
    const logged = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "connection.failed"));
    expect(
      logged.map((one) => one.targetId).filter((id) => heard.some((one) => one.id === id)),
    ).toEqual(heard.map((one) => one.id));
    const sent = await db.select().from(schema.jobs).where(eq(schema.jobs.queue, OUTBOUND_QUEUE));
    const events = sent.map((job) => job.payload as { webhookId: string; event: BusEvent });
    expect(events.filter((one) => one.webhookId === endpoint.id).map((one) => one.event)).toEqual([
      expect.objectContaining({
        type: "connection.failed",
        payload: { workspaceId: ws, connectionId: shared.id, provider: "github", error: refused },
      }),
    ]);
    // Whoever connected it finds it in their inbox, until it works again.
    const waiting = async () =>
      (await listItems(db, userId, { kinds: ["connection"] }))
        .map((item) => item.refId)
        .filter((id) => heard.some((one) => one.id === id));
    expect(await waiting()).toEqual([ran.id, own.id, shared.id]);
    await ask(shared.id, () => Response.json({ login: "ada" }));
    expect((await read(shared.id)).status).toBe("active");
    expect(await waiting()).toEqual([ran.id, own.id]);
    await db.delete(schema.outboundWebhooks).where(eq(schema.outboundWebhooks.id, endpoint.id));
  }, 30_000);

  /** An MCP server that takes one token, and a REST API that takes none of its tokens. */
  function server(token: string, host: string): Answer {
    return ({ url, method, authorization, body }) => {
      if (url.host !== host) return Response.json({ message: "who?" }, { status: 401 });
      if (authorization !== `Bearer ${token}`) return new Response("no", { status: 401 });
      if (method !== "POST") return new Response(null, { status: 405 });
      const asked = JSON.parse(body) as { id?: number; method: string };
      if (asked.id === undefined) return new Response(null, { status: 202 });
      const result =
        asked.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "stand-in", version: "1" },
            }
          : { tools: [{ name: "list_projects", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id: asked.id, result });
    };
  }

  test("a sign-in at an MCP server is tested there, and its token goes nowhere else", async () => {
    const metadata = { clientId: "c", lane: "dcr", mcpUrl: "https://mcp.example.test/mcp" };
    const pair = { access: "mcp-only-token" };
    const { service, sent } = perch(server("mcp-only-token", "mcp.example.test"));
    const row = await signedIn({ provider: "supabase", kind: "mcp_oauth", pair, metadata });
    await service.test(row);
    expect((await read(row.id)).status).toBe("active");
    expect(new Set(sent.map((one) => one.url.host))).toEqual(new Set(["mcp.example.test"]));

    // The server itself saying no is a no.
    const other = perch(server("another-token", "mcp.example.test"));
    await expect(other.service.test(row)).rejects.toMatchObject({ status: 502 });
    expect((await read(row.id)).status).toBe("invalid");

    // Nor does anything else that needs the provider's own API get it: a deploy, a push.
    const before = sent.length;
    const elsewhere = await signedIn({ provider: "vercel", kind: "mcp_oauth", pair, metadata });
    await expect(service.apiToken(elsewhere)).rejects.toMatchObject({ status: 422 });
    const forge = await signedIn({ provider: "github", kind: "mcp_oauth", pair, metadata });
    await expect(
      service.repositoryToken(forge, "https://github.com/o/r.git"),
    ).rejects.toMatchObject({ status: 422 });
    // Nor when nobody told the project where its repository is, and it is not one to pick for git.
    await expect(service.gitCredential(forge, null, "r", "push")).rejects.toMatchObject({
      status: 422,
    });
    expect(service.hostsRepositories(forge)).toBe(false);
    expect(sent.length).toBe(before);
    // The provider's own server with parameters on its address is still the provider's.
    const own = { ...metadata, mcpUrl: "https://mcp.vercel.com/?project=nest" };
    const narrowed = await signedIn({ provider: "vercel", kind: "mcp_oauth", pair, metadata: own });
    expect(await service.apiToken(narrowed)).toBe("mcp-only-token");
  }, 30_000);

  /** A GitHub that keeps one grant per person and app, with every token of it, as the real one does. */
  function grants() {
    const live = new Set<string>();
    let n = 0;
    const answer: Answer = ({ method, url, authorization, body }) => {
      if (url.pathname === "/login/oauth/access_token") {
        n += 1;
        live.add(`gho_${n}`);
        return Response.json({ access_token: `gho_${n}`, scope: "repo,read:org" });
      }
      if (method === "DELETE") {
        const { access_token } = JSON.parse(body) as { access_token: string };
        if (url.pathname.endsWith("/grant")) live.clear();
        else live.delete(access_token);
        return new Response(null, { status: 204 });
      }
      return live.has((authorization ?? "").replace("Bearer ", ""))
        ? Response.json({ login: "una" })
        : Response.json({ message: "Bad credentials" }, { status: 401 });
    };
    return answer;
  }

  /** Signs in the way the browser does, and hands back the row. */
  async function signIn(service: ConnectionsService, ownerType: "user" | "workspace") {
    const who = { workspaceId: ws, userId };
    const { state } = await service.startOAuth({ ...who, provider: "github", ownerType });
    return await service.finishOAuth({ state, code: "c", provider: "github", userId, meta: {} });
  }

  test("a registered app is listed without its secret, keeps it, and can be removed", async () => {
    const at = `/api/workspaces/${ws}/oauth-clients`;
    const save = async (json: Record<string, unknown>) =>
      (await call(at, una, { method: "POST", json: { provider: "jira", ...json } })).status;
    const listed = async () => {
      const { text, body } = await call(at, una);
      expect(text).not.toContain("jira-secret");
      const { clients } = body as { clients: { provider: string }[] };
      return clients.filter((one) => one.provider === "jira");
    };
    const told: unknown[] = [];
    const stop = booted.bus.subscribe("workspace.updated", (event) => {
      told.push(event.payload.changes);
    });
    expect(await listed()).toEqual([]);
    expect(await save({ client_id: "app-1", client_secret: "jira-secret" })).toBe(201);
    const app = { provider: "jira", client_id: "app-1", has_secret: true, instance: false };
    expect(await listed()).toMatchObject([app]);
    // An empty box means that nobody typed the secret, not that there is none any more.
    expect(await save({ client_id: "app-1" })).toBe(201);
    expect(await listed()).toMatchObject([app]);
    // Another app has a secret of its own, or none.
    expect(await save({ client_id: "app-2" })).toBe(201);
    expect(await listed()).toMatchObject([{ client_id: "app-2", has_secret: false }]);
    expect(await save({ client_id: "app-2", client_secret: "sec\u200bret" })).toBe(422);
    const remove = async () => (await call(`${at}/jira`, una, { method: "DELETE" })).status;
    expect(await remove()).toBe(204);
    expect(await listed()).toEqual([]);
    expect(await remove()).toBe(404);
    expect(told).toEqual([
      ...Array.from({ length: 3 }, () => ["oauth_clients", "oauth_clients:jira"]),
      ["oauth_clients", "oauth_clients:-jira"],
    ]);
    stop();
  }, 30_000);

  test("removing one sign-in leaves the others alive at the provider", async () => {
    const { service, sent } = perch(grants());
    await service.registerApp({
      workspaceId: ws,
      provider: "github",
      clientId: "gh-app",
      clientSecret: "gh-secret",
      by,
    });
    const shared = await signIn(service, "workspace");
    const own = await signIn(service, "user");
    expect(own.scopes).toEqual(["repo", "read:org"]);
    const handedBack = () =>
      sent.filter((one) => one.method === "DELETE").map((one) => one.url.pathname);
    await service.remove(own, by);
    expect(handedBack()).toEqual(["/applications/gh-app/token"]);
    await service.test(shared);
    // With the last one goes what the person allowed the app at GitHub.
    await service.remove(shared, by);
    expect(handedBack().at(-1)).toBe("/applications/gh-app/grant");
  }, 30_000);

  test("a sign-in that fails says why, to the person and in the log", async () => {
    const { service, log } = perch(() =>
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    const failed = await signIn(service, "user").catch((error: unknown) => error);
    expect(failed).toMatchObject({ status: 422 });
    expect(String(failed)).toContain("invalid_client");
    const lines = log().trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("invalid_client");
    expect(lines[0]).not.toContain("gh-secret");
  }, 30_000);

  test("somebody who leaves takes their own logins with them, at the provider as well", async () => {
    const { service, sent } = perch(() => new Response(null, { status: 200 }));
    const stop = service.start();
    const leaver = await signUp("Lee", `lee-state-${Date.now()}@perch.test`);
    const db = booted.db.db;
    const theirs = async (ownerType: "user" | "workspace", refresh: string) =>
      await insertConnection(db, {
        workspaceId: ws,
        ownerType,
        ownerId: leaver.id,
        provider: "supabase",
        kind: "mcp_oauth",
        ciphertext: await booted.vault.encrypt(
          JSON.stringify({ access: "a", refresh }),
          `connection:${ws}`,
        ),
        scopes: [],
        expiresAt: null,
        metadata: { clientId: "c", revocationEndpoint: "https://auth.example.test/revoke" },
      });
    await insertMembership(db, { workspaceId: ws, userId: leaver.id, role: "admin" });
    const own = await theirs("user", "lees-own");
    const team = await theirs("workspace", "the-teams");
    expect(await service.connectionFor(ws, leaver.id, own.id)).not.toBeNull();
    await removeMember(db, booted.bus, { workspaceId: ws, userId: leaver.id, by });
    await service.settled();
    expect(await getConnection(db, own.id)).toBeNull();
    expect((await getConnection(db, team.id))?.status).toBe("active");
    const returned = () => sent.map((one) => new URLSearchParams(one.body).get("token"));
    expect(returned()).toEqual(["lees-own"]);
    stop();

    // One that was there from before, or that nobody heard the removal of: of no use meanwhile, and
    // gone with the next start.
    const missed = await theirs("user", "missed");
    expect(await service.connectionFor(ws, leaver.id, missed.id)).toBeNull();
    await service.forgetLeavers();
    await service.settled();
    expect(await getConnection(db, missed.id)).toBeNull();
    expect(returned()).toEqual(["lees-own", "missed"]);
    expect(await count()).toBeGreaterThan(0);
  }, 30_000);

  test("what becomes of somebody's own connection is told to them and to nobody else", async () => {
    const heard: { topics: string[]; type: string }[] = [];
    const stop = booted.bus.subscribe("*", (event) => {
      if (/^(connection|tools)\./.test(event.type)) heard.push(event);
    });
    const { service } = perch(server("sbp_token", "mcp.example.test"));
    const make = async (ownerType: "user" | "workspace") =>
      await insertConnection(booted.db.db, {
        workspaceId: ws,
        ownerType,
        ownerId: userId,
        provider: "linear",
        kind: "token",
        ciphertext: await booted.vault.encrypt("lin_api_1", `connection:${ws}`),
        scopes: [],
        expiresAt: null,
        metadata: {},
      });
    const everything = async (ownerType: "user" | "workspace") => {
      heard.length = 0;
      const token = "lin_api_1234567890";
      const who = { workspaceId: ws, userId };
      await service.addToken({ ...who, provider: "linear", token, ownerType, by });
      const row = await make(ownerType);
      const session = { subjectType: "session" as const, subjectId: crypto.randomUUID() };
      const given = { connection: row, ...session, grantedBy: userId, shared: false, by };
      const grant = await service.grant(given);
      await service.revoke(row, grant.id, by);
      await booted.mcp
        .call({ connection: row, allowList: [], tool: "t", args: {}, by, callerId: userId })
        .catch(() => undefined);
      await service.remove(row, by);
      expect(heard.map((one) => one.type)).toEqual([
        "connection.created",
        "connection.grant_added",
        "connection.grant_removed",
        "tools.called",
        "connection.revoked",
      ]);
      return [...new Set(heard.flatMap((one) => one.topics))];
    };
    expect(await everything("user")).toEqual([`inbox:${userId}`]);
    expect(await everything("workspace")).toEqual([`ws:${ws}`]);
    stop();
  }, 30_000);
});
