import { afterEach, describe, expect, test } from "bun:test";
import { errorResponseSchema } from "@perch/events";
import { generateMasterKey } from "@perch/vault";
import { trustedOrigins } from "../src/auth/edge.ts";
import { type Booted, boot } from "../src/boot.ts";
import { type Env, EnvError, loadEnv, previewOriginOf } from "../src/env.ts";
import { silentLogger } from "../src/logging.ts";
import { type RunningServer, serve } from "../src/server.ts";

/**
 * Where the preview listener is, and what an instance does when it has no address for one
 * (ADR-0197). Everything here is decided before a preview exists, so none is needed: a preview that
 * is somebody's to open is preview-origin.test.ts.
 */

const LAPTOP = {
  DATABASE_URL: "pglite://memory",
  PERCH_MASTER_KEY: generateMasterKey(),
  PERCH_LOG_LEVEL: "silent",
  PERCH_DATA_DIR: "/tmp/perch-test-data",
  PERCH_PUBLIC_URL: "http://localhost:3000",
};
const TEAM = {
  DATABASE_URL: "postgres://perch@localhost/perch",
  PERCH_MASTER_KEY: LAPTOP.PERCH_MASTER_KEY,
  PERCH_PUBLIC_URL: "https://perch.example.com",
};

describe("the settings", () => {
  const origin = (source: Record<string, string>) => {
    const env = loadEnv(source);
    return previewOriginOf(env, env.previewPort);
  };

  test("laptop mode has an address without being told: its own host, on 7373 or the port named", () => {
    expect(origin(LAPTOP)).toBe("http://localhost:7373");
    expect(origin({ ...LAPTOP, PERCH_PREVIEW_PORT: "9000" })).toBe("http://localhost:9000");
    expect(origin({ ...LAPTOP, PERCH_PREVIEW_URL: "https://previews.example.dev" })).toBe(
      "https://previews.example.dev",
    );
    // What a compose file passes on for a setting nobody made.
    expect(origin({ ...LAPTOP, PERCH_PREVIEW_PORT: "", PERCH_PREVIEW_URL: "" })).toBe(
      "http://localhost:7373",
    );
  });

  test("one that would work out to Perch's own, behind a proxy that has the port, is none", () => {
    expect(origin({ ...LAPTOP, PERCH_PUBLIC_URL: "https://perch.example.com:7373" })).toBe(
      undefined,
    );
  });

  test("a team instance has the one it is given, and otherwise none", () => {
    expect(origin(TEAM)).toBeUndefined();
    expect(origin({ ...TEAM, PERCH_PREVIEW_PORT: "9000" })).toBeUndefined();
    expect(origin({ ...TEAM, PERCH_PREVIEW_URL: "https://perch.example.com:8443/" })).toBe(
      "https://perch.example.com:8443",
    );
  });

  test("an address on Perch's own origin, or one that is not an origin, stops the start", () => {
    for (const [value, says] of [
      ["https://perch.example.com", "own origin"],
      ["https://perch.example.com:443/", "own origin"],
      ["https://PERCH.example.com", "own origin"],
      ["https://perch.example.com:8443/previews", "with no path"],
      ["ftp://perch.example.com:8443", "PERCH_PREVIEW_URL"],
      ["perch.example.com:8443", "PERCH_PREVIEW_URL"],
    ] as const) {
      const start = () => loadEnv({ ...TEAM, PERCH_PREVIEW_URL: value });
      expect(start, value).toThrow(EnvError);
      expect(start, value).toThrow(says);
    }
  });
});

describe("the origin laptop mode takes for Perch's own besides its own", () => {
  // The web app's dev server while somebody works on Perch: its pages may write as whoever is
  // signed in, so a preview is never put there.
  test("is no place for previews, asked for by address or by port", () => {
    for (const source of [
      { PERCH_PREVIEW_URL: "http://localhost:5173" },
      { PERCH_PREVIEW_URL: "http://127.0.0.1:5173" },
      { PERCH_PREVIEW_PORT: "5173" },
    ]) {
      expect(() => loadEnv({ ...LAPTOP, ...source }), JSON.stringify(source)).toThrow(EnvError);
    }
    // A team instance takes nobody's pages for its own but its own.
    expect(loadEnv({ ...TEAM, PERCH_PREVIEW_PORT: "5173" }).previewPort).toBe(5173);
  });

  test("nor is it one they end up in, as the port beside the app's own would be", async () => {
    const at = await start(LAPTOP, { previewPort: 5173 });
    expect(at.previews.port).not.toBe(5173);
    expect(trustedOrigins((booted as Booted).env)).not.toContain(at.previewUrl);
  }, 60_000);
});

let booted: Booted | null = null;
let running: RunningServer | null = null;

afterEach(async () => {
  if (running) await running.stop();
  else await booted?.close();
  booted = null;
  running = null;
});

async function start(
  source: Record<string, string>,
  options: Parameters<typeof serve>[1] = {},
  change: Partial<Env> = {},
): Promise<RunningServer> {
  booted = await boot({ env: { ...loadEnv(source), ...change }, log: silentLogger() });
  running = serve(booted, { port: 0, hostname: "127.0.0.1", ...options });
  return running;
}

/** Something else on this machine, on a port of its own. */
function neighbour() {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("mine") });
  return { port: server.port as number, stop: () => server.stop(true) };
}

async function reasonOf(res: Response) {
  const { error } = errorResponseSchema.parse(await res.json());
  return { code: error.code, message: error.message, ...error.details };
}

const PATH = `/p/${crypto.randomUUID()}/5173/app?x=1`;

describe("the port", () => {
  test("one nobody chose gives way to a free one, and the addresses follow", async () => {
    const other = neighbour();
    try {
      const at = await start(LAPTOP, { previewPort: other.port });
      expect(at.previews.port).not.toBe(other.port);
      expect(at.previewUrl).toBe(`http://localhost:${at.previews.port}`);
      const moved = await fetch(`${at.url}${PATH}`, { redirect: "manual" });
      expect(moved.headers.get("location")).toBe(`${at.previewUrl}${PATH}`);
    } finally {
      other.stop();
    }
  }, 60_000);

  test("nor does a team instance that serves no path previews stop for a port it has no use for", async () => {
    const other = neighbour();
    try {
      for (const source of [LAPTOP, { ...LAPTOP, PERCH_PREVIEW_DOMAIN: "preview.example.com" }]) {
        const at = await start(source, { previewPort: other.port }, { mode: "team" });
        expect((await fetch(`${at.url}/api/health`)).status).toBe(200);
        // No address leads to the port, so none leads to whatever has it.
        expect(at.previewUrl).toBeUndefined();
        await at.stop();
        running = null;
        booted = null;
      }
    } finally {
      other.stop();
    }
  }, 60_000);

  test("one that was chosen, or stands behind an address, does not: the start fails and says why", async () => {
    const other = neighbour();
    try {
      const main = neighbour();
      main.stop();
      for (const chosen of [
        { source: { ...LAPTOP, PERCH_PREVIEW_PORT: String(other.port) }, options: {} },
        {
          source: { ...LAPTOP, PERCH_PREVIEW_URL: "https://previews.example.dev" },
          options: { previewPort: other.port },
        },
        {
          source: { ...LAPTOP, PERCH_PREVIEW_URL: "https://previews.example.dev" },
          options: { previewPort: other.port },
          change: { mode: "team" as const },
        },
      ]) {
        await expect(
          start(chosen.source, { port: main.port, ...chosen.options }, chosen.change),
        ).rejects.toThrow(`port ${other.port}, which previews are served on, is taken`);
        // Perch's own port is let go of again, for the start that follows.
        const again = Bun.serve({
          port: main.port,
          hostname: "127.0.0.1",
          fetch: () => new Response(""),
        });
        again.stop(true);
        await booted?.close();
        booted = null;
      }
    } finally {
      other.stop();
    }
  }, 60_000);
});

describe("an instance with no address for previews", () => {
  test("refuses them on both listeners, and says which setting it wants", async () => {
    const at = await start(LAPTOP, {}, { mode: "team" });
    expect(at.previewUrl).toBeUndefined();
    const own = `http://127.0.0.1:${at.previews.port}`;
    for (const base of [at.url, own]) {
      const refused = await fetch(`${base}${PATH}`, { redirect: "manual" });
      expect(refused.status, base).toBe(409);
      const said = await reasonOf(refused);
      expect(said).toMatchObject({ code: "conflict", setting: "PERCH_PREVIEW_URL" });
      expect(said.message).toContain("PERCH_PREVIEW_URL");
    }
  }, 60_000);

  test("but a preview domain is one, and old path addresses are sent to it", async () => {
    const at = await start(
      { ...LAPTOP, PERCH_PREVIEW_DOMAIN: "preview.example.com" },
      {},
      { mode: "team" },
    );
    const moved = await fetch(`${at.url}/p/nest/5173/app?perch_share=tok`, { redirect: "manual" });
    expect(moved.status).toBe(302);
    expect(moved.headers.get("location")).toBe(
      "http://5173--nest.preview.example.com:3000/app?perch_share=tok",
    );
    // An id nobody has is not told apart from a workspace: there is no name to send it to.
    expect((await fetch(`${at.url}${PATH}`, { redirect: "manual" })).status).toBe(404);
  }, 60_000);
});

describe("the names it answers to", () => {
  test("a hostname of its own is the preview listener's alone", async () => {
    const at = await start({ ...LAPTOP, PERCH_PREVIEW_URL: "https://previews.example.dev" });
    const own = `http://127.0.0.1:${at.previews.port}`;
    const host = "previews.example.dev";
    // Answered, by there being no such preview.
    expect((await fetch(`${own}${PATH}`, { headers: { host } })).status).toBe(404);
    const elsewhere = await fetch(`${own}${PATH}`, { headers: { host: "attacker.example" } });
    expect(await reasonOf(elsewhere)).toMatchObject({ reason: "host_not_allowed" });
    // Pointed at Perch's own port by mistake, that name gets nothing of Perch.
    const perch = await fetch(`${at.url}/api/instance`, { headers: { host } });
    expect(await reasonOf(perch)).toMatchObject({ reason: "host_not_allowed" });
  }, 60_000);

  test("Perch's own address is not one of them: a proxy cannot put previews back on it", async () => {
    const at = await start({ ...LAPTOP, PERCH_PUBLIC_URL: "https://perch.example.com" });
    const own = `http://127.0.0.1:${at.previews.port}`;
    for (const host of ["perch.example.com", "perch.example.com:443", "PERCH.example.com."]) {
      const refused = await fetch(`${own}${PATH}`, { headers: { host } });
      expect(refused.status, host).toBe(403);
      expect(await reasonOf(refused), host).toMatchObject({ reason: "preview_origin" });
    }
    const beside = await fetch(`${own}${PATH}`, { headers: { host: "perch.example.com:7373" } });
    expect(beside.status).toBe(404);
  }, 60_000);
});

test("a service worker an old preview left on Perch's origin is given its way out", async () => {
  const at = await start(LAPTOP);
  const script = await fetch(`${at.url}${PATH}`, { headers: { "service-worker": "script" } });
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("text/javascript");
  // Its scope may have been wider than its directory, and the update is held to the same rule.
  expect(script.headers.get("service-worker-allowed")).toBe("/");
  expect(await script.text()).toContain("registration.unregister()");
}, 60_000);
