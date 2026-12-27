import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPerchClient } from "@perch/api-client";
import { errorResponseSchema } from "@perch/events";
import { nextCronRun } from "@perch/jobs";
import type { Booted } from "../src/boot.ts";
import { API_VERSION } from "../src/context.ts";
import { loadEnv, urlHost } from "../src/env.ts";
import { serve } from "../src/server.ts";
import { whyNotStarted } from "../src/startup.ts";
import { bootTestApp } from "../src/testing.ts";

let booted: Booted;

/** The generated client pointed at the in-process app (no socket). */
const client = () =>
  createPerchClient({
    baseUrl: "http://perch.test",
    fetch: (request: Request) => Promise.resolve(booted.app.request(request)),
  });

beforeAll(async () => {
  booted = await bootTestApp();
}, 60_000);

afterAll(async () => {
  await booted.close();
});

const WS = "/api/workspaces/{ws}";
const PROJECT = `${WS}/projects/{p}`;

/** Spec §7.1's REST resources, written out, in its order. better-auth's and the ones that are not
 * JSON (`/p/…`, `/hooks/…`, `/v1`, `/mcp`) are not in the document. */
const SPEC_PATHS = [
  "/api/me",
  "/api/me/tokens",
  "/api/workspaces",
  `${WS}/members`,
  `${WS}/invites`,
  "/api/invites/{token}/accept",
  `${WS}/projects`,
  `${WS}/projects/clone`,
  `${PROJECT}/env`,
  `${WS}/runners`,
  `${WS}/runners/{runner}/ports`,
  `${WS}/files`,
  "/api/files/{id}",
  "/api/files/{id}/preview",
  `${WS}/channels`,
  `${WS}/channels/{channel}/members`,
  `${WS}/channels/{channel}/messages`,
  "/api/messages/{m}",
  "/api/messages/{m}/reactions",
  "/api/messages/{m}/thread",
  "/api/threads/{root}/facts",
  `${WS}/search`,
  `${WS}/bots`,
  `${WS}/bots/{bot}/install`,
  `${WS}/bots/{bot}/test`,
  `${WS}/bots/{bot}/runs`,
  `${WS}/bots/{bot}/tokens`,
  `${WS}/credentials`,
  `${WS}/model-profiles`,
  `${WS}/models`,
  `${WS}/virtual-keys`,
  `${WS}/usage`,
  `${PROJECT}/sessions`,
  "/api/sessions/{s}/turns",
  "/api/sessions/{s}/permissions/{id}",
  "/api/sessions/{s}/cancel",
  "/api/sessions/{s}/events",
  "/api/sessions/{s}/diff",
  "/api/sessions/{s}/diff/apply",
  "/api/sessions/{s}/checkpoints/{turn}/restore",
  "/api/sessions/{s}/share",
  `${WS}/connections`,
  `${WS}/connections/start`,
  "/api/connect/callback/{provider}",
  `${WS}/connections/{id}/test`,
  `${WS}/connections/{id}/grants`,
  `${WS}/oauth-clients`,
  `${WS}/mcp-servers`,
  "/.well-known/oauth-client-metadata.json",
  `${PROJECT}/previews`,
  `${PROJECT}/previews/{port}/share`,
  "/api/preview-shares/{id}",
  `${PROJECT}/work-items`,
  "/api/work-items/{id}",
  "/api/work-items/{id}/start-session",
  "/api/work-items/{id}/intake/accept",
  "/api/work-items/{id}/intake/decline",
  `${PROJECT}/cycles`,
  `${PROJECT}/modules`,
  `${WS}/views`,
  `${PROJECT}/intake`,
  "/api/inbox",
  "/api/inbox/{id}/resolve",
  "/api/inbox/{id}/snooze",
  `${WS}/policy`,
  `${PROJECT}/policy`,
  `${WS}/policy/evaluate`,
  `${WS}/webhooks/inbound`,
  `${WS}/webhooks/outbound`,
  "/api/admin/settings",
  "/api/admin/audit",
  "/api/admin/backup",
  "/api/health",
  "/api/version",
];

/** The ones that are somewhere else, or (null) not built: ADR-0221 records each. */
const MOVED: Record<string, string | null> = {
  "/api/messages/{m}": `${WS}/messages/{m}`,
  "/api/messages/{m}/reactions": `${WS}/messages/{m}/reactions`,
  "/api/messages/{m}/thread": `${WS}/messages/{m}/thread`,
  "/api/sessions/{s}/share": null,
  [`${WS}/webhooks/inbound`]: `${WS}/webhooks`,
};

describe("apps/api skeleton (task 0.7)", () => {
  test("GET /api/health is typed end to end through the generated client", async () => {
    const { data, error, response } = await client().GET("/api/health");
    expect(error).toBeUndefined();
    expect(response.status).toBe(200);
    // `data` is typed from the OpenAPI document: status is "ok" | "degraded", checks.database exists.
    expect(data?.status).toBe("ok");
    expect(data?.checks.database).toBe("ok");
    expect(Date.parse(data?.ts ?? "")).toBeGreaterThan(0);
    expect(response.headers.get("perch-version")).toBe(API_VERSION);
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("GET /api/version reports the build, contract version, runtime, and mode", async () => {
    const { data } = await client().GET("/api/version");
    expect(data?.api_version).toBe(API_VERSION);
    expect(data?.runtime).toBe(`bun ${Bun.version}`);
    expect(data?.mode).toBe("laptop");
  });

  test("the OpenAPI document is served and the committed copy matches it", async () => {
    const res = await booted.app.request("/api/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      servers: unknown;
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/api/health", "/api/version"]));
    const committed = JSON.parse(
      readFileSync(
        resolve(import.meta.dir, "..", "..", "..", "packages", "api-client", "openapi.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    doc.servers = [{ url: "/" }];
    expect(committed).toEqual(doc);
  });

  test("every resource spec §7.1 names is there, or an ADR says where it went", async () => {
    const { paths } = (await (await booted.app.request("/api/openapi.json")).json()) as {
      paths: Record<string, unknown>;
    };
    /** A path without the names of its parameters, which are nobody's contract. */
    const shape = (path: string) => path.replace(/\{[^}]+\}/g, "{}");
    const served = new Set(Object.keys(paths).map(shape));
    const missing = SPEC_PATHS.filter((path) => !served.has(shape(path)));
    expect(missing).toEqual(Object.keys(MOVED));
    for (const [path, now] of Object.entries(MOVED)) {
      if (now) expect(served.has(shape(now)), `${path} is at ${now}`).toBe(true);
    }
  });

  test("errors use the §7.8 shape with a request id; unknown routes are not_found", async () => {
    const res = await booted.app.request("/api/nope");
    expect(res.status).toBe(404);
    const body = errorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("not_found");
    expect(body.request_id).toBe(res.headers.get("x-request-id") ?? "");
  });

  test("an unsupported Perch-Version is a validation error and a client request id is echoed", async () => {
    const res = await booted.app.request("/api/health", {
      headers: { "perch-version": "1999-01-01", "x-request-id": "req_abcdef123456" },
    });
    expect(res.status).toBe(422);
    const body = errorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("validation");
    expect(body.error.details?.supported).toEqual([API_VERSION]);
    expect(body.request_id).toBe("req_abcdef123456");
  });

  test("the environment loader infers modes and derives secrets", () => {
    const laptop = loadEnv({
      DATABASE_URL: "pglite://memory",
      PERCH_MASTER_KEY: booted.env.masterKey,
    });
    expect(laptop.mode).toBe("laptop");
    expect(laptop.runner.mode).toBe("inprocess");
    expect(laptop.allowLoopbackRedirects).toBe(true);
    expect(laptop.sessionSecret.length).toBeGreaterThan(20);
    expect(() => loadEnv({ DATABASE_URL: "postgres://x/y" })).toThrow(/PERCH_PUBLIC_URL/);
    expect(() =>
      loadEnv({ DATABASE_URL: "postgres://x/y", PERCH_PUBLIC_URL: "https://perch.example.test" }),
    ).toThrow(/PERCH_MASTER_KEY/);
    const team = loadEnv({
      DATABASE_URL: "postgres://x/y",
      PERCH_PUBLIC_URL: "https://perch.example.test/",
      PERCH_MASTER_KEY: booted.env.masterKey,
      PERCH_TELEMETRY: "on",
    });
    expect(team.mode).toBe("team");
    expect(team.publicUrl).toBe("https://perch.example.test");
    expect(team.runner.mode).toBe("docker");
    expect(team.telemetry).toBe(true);
    expect(team.allowLoopbackRedirects).toBe(false);
  });

  test("a setting that is there and empty is one that nobody made", () => {
    const made = { DATABASE_URL: "pglite://memory", PERCH_MASTER_KEY: booted.env.masterKey };
    const empty = {
      PERCH_SESSION_SECRET: "",
      PERCH_BACKUP_KEEP: "",
      PERCH_TELEMETRY: "",
      PORT: "",
    };
    expect(loadEnv({ ...made, ...empty })).toEqual(loadEnv(made));
    // And a team instance is told what it lacks, by name.
    expect(() =>
      loadEnv({ DATABASE_URL: "postgres://x/y", PERCH_PUBLIC_URL: "", PERCH_MASTER_KEY: "" }),
    ).toThrow("PERCH_PUBLIC_URL is required");
  });

  test("an address is written with the brackets an IPv6 one has", () => {
    expect(["127.0.0.1", "::1", "0.0.0.0", "::", "perch.lan"].map(urlHost)).toEqual([
      "127.0.0.1",
      "[::1]",
      "localhost",
      "localhost",
      "perch.lan",
    ]);
  });

  test("what stops a start is said in words, and a fault of the code is not", async () => {
    const reason = (start: () => unknown) => {
      try {
        start();
      } catch (error) {
        return whyNotStarted(error);
      }
      return "started";
    };
    expect(reason(() => loadEnv({ PERCH_MASTER_KEY: "short" }))).toContain("PERCH_MASTER_KEY");
    expect(reason(() => loadEnv({ PERCH_BACKUP_KEEP: "seven" }))).toContain("PERCH_BACKUP_KEEP");
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    try {
      const at = { port: taken.port as number, hostname: "127.0.0.1" };
      expect(reason(() => serve(booted, at))).toBe(
        `port ${taken.port} is in use by another program`,
      );
    } finally {
      taken.stop(true);
    }
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(whyNotStarted(new Error("Failed query: select 1", { cause: refused }))).toBe(
      "connect ECONNREFUSED",
    );
    expect(whyNotStarted(new TypeError("x is not a function"))).toBeNull();
  });
});

describe("embedded web assets (task 0.15)", () => {
  test("serves the map with the SPA fallback, immutable hashed assets, and api routes untouched", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "perch-embedded-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Perch</title>");
    writeFileSync(join(dir, "assets", "index-abc.js"), "console.log(1)");
    const embedded = await bootTestApp({}, { setup: false });
    const { createApp } = await import("../src/app.ts");
    const app = createApp(embedded, {
      webDist: "/nonexistent",
      webAssets: {
        "/index.html": join(dir, "index.html"),
        "/assets/index-abc.js": join(dir, "assets", "index-abc.js"),
      },
    });
    const index = await app.request("/");
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("<title>Perch</title>");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    const asset = await app.request("/assets/index-abc.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(asset.headers.get("content-type")).toContain("javascript");
    const deep = await app.request("/the-nest/home");
    expect(await deep.text()).toContain("<title>Perch</title>");
    const api = await app.request("/api/nope");
    expect(api.status).toBe(404);
    expect(((await api.json()) as { error: { code: string } }).error.code).toBe("not_found");
    await embedded.close();
  }, 30_000); // boots a whole app on PGlite, like the beforeAll hooks of the other suites
});

describe("the sample settings", () => {
  const text = readFileSync(resolve(import.meta.dir, "../../../.env.example"), "utf8");
  /** Every setting that is commented out, with its value as compose and Bun read it. */
  const samples = [...text.matchAll(/^# ([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((match) => {
    const written = (match[2] ?? "").trim();
    const [, , quoted] = /^(["'])(.*)\1$/.exec(written) ?? [];
    return { name: match[1] ?? "", value: quoted ?? written.replace(/\s+#.*$/, "") };
  });
  const team = {
    DATABASE_URL: "postgres://perch@localhost/perch",
    PERCH_PUBLIC_URL: "https://perch.example.com",
    PERCH_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  };

  test("work as they stand: uncommented, each is a value and not a sentence about it", () => {
    expect(samples.length).toBeGreaterThan(40);
    for (const { name, value } of samples) {
      expect(value, name).not.toMatch(/\s\(|\)$/);
      // Three spaces are where a remark used to begin.
      expect(value, name).not.toContain("   ");
      expect(() => loadEnv({ ...team, [name]: value }), name).not.toThrow();
    }
    const env = loadEnv({ ...team, ...Object.fromEntries(samples.map((s) => [s.name, s.value])) });
    expect(nextCronRun(env.backup.cron, new Date()).getUTCHours()).toBe(3);
    for (const url of env.ollamaUrls) expect(URL.canParse(url), url).toBe(true);
    // Left empty, the session secret is the one derived from this instance's own key.
    expect(env.sessionSecret).toBe(loadEnv(team).sessionSecret);
  });
});
