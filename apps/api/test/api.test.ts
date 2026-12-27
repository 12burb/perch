import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { createPerchClient } from "@perch/api-client";
import { errorResponseSchema } from "@perch/events";
import type { Booted } from "../src/boot.ts";
import { API_VERSION } from "../src/context.ts";
import { loadEnv, UNUSED_SETTINGS } from "../src/env.ts";
import { createLogger } from "../src/logging.ts";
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
  });

  test("a setting that does nothing is said to at boot, and every one that is read does something", async () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const app = await bootTestApp(
      { PERCH_S3_BUCKET: "uploads", PERCH_DEFAULT_LOCALE: "de", PERCH_FLAGS: "cli_harness" },
      { setup: false, log: createLogger({ level: "warn", destination }) },
    );
    await app.close();
    const warned = lines.join("");
    expect(warned).toContain("PERCH_S3_BUCKET");
    expect(warned).toContain("PERCH_DEFAULT_LOCALE");
    expect(warned).not.toContain("PERCH_FLAGS");

    // Whatever the environment is turned into has somebody who asks for it.
    const src = resolve(import.meta.dir, "..", "src");
    const code = [...new Bun.Glob("**/*.ts").scanSync(src)]
      .filter((path) => path !== "env.ts")
      .map((path) => readFileSync(resolve(src, path), "utf8"))
      .join("\n");
    const unread = Object.keys(booted.env).filter(
      (key) => !new RegExp(`[.?]${key}\\b|\\b${key}\\b[^:]*\\} = `).test(code),
    );
    // But for the data directory, which env.ts asks itself: the key and the files are under it.
    expect(unread).toEqual(["dataDir"]);

    // And the file operators copy offers none of them.
    const example = readFileSync(resolve(src, "..", "..", "..", ".env.example"), "utf8");
    for (const name of UNUSED_SETTINGS) expect(example).not.toContain(`${name}=`);
  }, 30_000);
});

describe("the web app is served the same from a directory and from the binary (task 0.15)", () => {
  test("hashed assets are kept for ever, the pages are asked for again, and a missing asset is a 404", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "perch-embedded-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Perch</title>");
    writeFileSync(join(dir, "sw.js"), "self.skipWaiting()");
    writeFileSync(join(dir, "assets", "index-abc.js"), "console.log(1)");
    const booted = await bootTestApp({}, { setup: false });
    const { createApp } = await import("../src/app.ts");
    try {
      for (const [how, web] of [
        [
          "embedded",
          {
            webDist: "/nonexistent",
            webAssets: {
              "/index.html": join(dir, "index.html"),
              "/sw.js": join(dir, "sw.js"),
              "/assets/index-abc.js": join(dir, "assets", "index-abc.js"),
            },
          },
        ],
        ["directory", { webDist: dir }],
      ] as const) {
        const app = createApp(booted, web);
        const index = await app.request("/");
        expect(index.status, how).toBe(200);
        expect(await index.text(), how).toContain("<title>Perch</title>");
        expect(index.headers.get("cache-control"), how).toBe("no-cache");
        const asset = await app.request("/assets/index-abc.js");
        expect(asset.status, how).toBe(200);
        expect(asset.headers.get("cache-control"), how).toBe("public, max-age=31536000, immutable");
        expect(asset.headers.get("content-type"), how).toContain("javascript");
        const worker = await app.request("/sw.js");
        expect(await worker.text(), how).toBe("self.skipWaiting()");
        expect(worker.headers.get("cache-control"), how).toBe("no-cache");
        const deep = await app.request("/the-nest/home");
        expect(await deep.text(), how).toContain("<title>Perch</title>");
        expect(deep.headers.get("cache-control"), how).toBe("no-cache");
        // The chunk an open tab asks for after an upgrade: not a page with a script's name.
        const gone = await app.request("/assets/index-old.js");
        expect(gone.status, how).toBe(404);
        expect(gone.headers.get("content-type"), how).toContain("json");
        expect(gone.headers.get("cache-control"), how).toBe("no-cache");
        const api = await app.request("/api/nope");
        expect(api.status, how).toBe(404);
        const { error } = (await api.json()) as { error: { code: string } };
        expect(error.code, how).toBe("not_found");
      }
    } finally {
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000); // boots a whole app on PGlite, like the beforeAll hooks of the other suites
});
