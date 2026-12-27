import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  browserCandidates,
  collect,
  findBrowser,
  NoBrowser,
  type PageConsoleLine,
  type PageFailedRequest,
  visit,
} from "../src/screenshot.ts";

/**
 * Task 2.16 (spec §5.6): the runner's screenshot. What a unit test can hold it to is where it looks
 * for a browser, in which order, and that a runner without one says so rather than failing oddly.
 */

describe("the runner's screenshot", () => {
  test("the operator's choice comes before anything installed", () => {
    const found = browserCandidates({
      PERCH_CHROMIUM: "/opt/mine/chrome",
      PLAYWRIGHT_CHROMIUM_EXECUTABLE: "/opt/pw/chrome",
    });
    expect(found[0]).toBe("/opt/mine/chrome");
    expect(found[1]).toBe("/opt/pw/chrome");
    expect(found).toContain("/usr/bin/chromium");
  });

  test("a path that is not there is not a browser", () => {
    // Whether this machine has one of the known browsers is not this test's business; that the
    // named path is skipped because nothing is at it, is.
    expect(findBrowser({ PERCH_CHROMIUM: "/nowhere/chrome" })).not.toBe("/nowhere/chrome");
  });

  test("what Playwright downloaded counts as installed, newest first", () => {
    // Playwright's layout is per platform: linux-x64 gets a Chrome-for-Testing build under
    // `chrome-linux64`, linux-arm64 its own under `chrome-linux`. Looking for one of those and not
    // the other is what turned CI red on 591dca0, so every platform is checked here.
    const root = mkdtempSync(join(tmpdir(), "perch-browsers-"));
    try {
      for (const dir of ["chromium-1194", "chromium-1100", "chromium_headless_shell-1194"])
        mkdirSync(join(root, dir));
      const env = { PLAYWRIGHT_BROWSERS_PATH: root };

      const linux = browserCandidates(env, "linux");
      expect(linux[0]).toBe(join(root, "chromium-1194", "chrome-linux64", "chrome"));
      expect(linux).toContain(join(root, "chromium-1194", "chrome-linux", "chrome"));
      // The older revision is a candidate, but after the newest one.
      expect(
        linux.indexOf(join(root, "chromium-1100", "chrome-linux64", "chrome")),
      ).toBeGreaterThan(linux.indexOf(join(root, "chromium-1194", "chrome-linux", "chrome")));
      // What the machine has installed comes before a headless shell, which is a browser only in
      // the sense that it speaks the same protocol.
      expect(linux.indexOf("/usr/bin/chromium")).toBeGreaterThan(
        linux.indexOf(join(root, "chromium-1194", "chrome-linux64", "chrome")),
      );
      expect(linux.indexOf("/usr/bin/chromium")).toBeLessThan(
        linux.indexOf(join(root, "chromium_headless_shell-1194", "chrome-linux", "headless_shell")),
      );

      expect(browserCandidates(env, "darwin")[0]).toBe(
        join(
          root,
          "chromium-1194",
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
      );
      expect(browserCandidates(env, "win32")[0]).toBe(
        join(root, "chromium-1194", "chrome-win64", "chrome.exe"),
      );

      // And the operator still wins.
      expect(browserCandidates({ ...env, PERCH_CHROMIUM: "/opt/mine/chrome" }, "linux")[0]).toBe(
        "/opt/mine/chrome",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a machine Playwright has never run on is not an error", () => {
    const candidates = browserCandidates(
      { HOME: join(tmpdir(), "perch-no-such-home"), PLAYWRIGHT_BROWSERS_PATH: undefined },
      "linux",
    );
    expect(candidates).toContain("/usr/bin/chromium");
  });

  test("a runner with no browser says what to do about it", () => {
    // Not by calling `screenshot`: whether this machine has a browser is the machine's business,
    // and on one that does the call would really start Chromium and wait for it.
    expect(new NoBrowser().message).toContain("PERCH_CHROMIUM");
    expect(new NoBrowser().name).toBe("NoBrowser");
  });
});

/**
 * Task 3.21: the visit, which is the screenshot with a verdict attached. It needs a real browser,
 * so it runs where there is one — which is the hosted image, a developer's laptop, and CI.
 */
const browser = findBrowser();

/**
 * CI installs a browser before running this file and says so. A machine without one skips the
 * visit; a CI job that skipped it would be a green step that tested nothing, which is worse than a
 * red one.
 */
test.skipIf(!process.env.PERCH_REQUIRE_BROWSER)("the browser CI installed is found", () => {
  expect(browser).not.toBeNull();
});

describe.skipIf(!browser)("visiting a page (task 3.21)", () => {
  test("a picture, what the page logged, and what it failed to fetch", async () => {
    const page = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        if (new URL(request.url).pathname === "/missing")
          return new Response("no", { status: 404 });
        return new Response(
          `<!doctype html><html><body><h1>hi</h1><script>
             console.log("a fine thing");
             console.error("a bad thing");
             fetch("/missing");
             setTimeout(() => { undefinedFunction(); }, 10);
           </script></body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    try {
      const seen = await visit({ port: page.port ?? 0, path: "/", width: 400, height: 300 });
      expect(seen.png.length).toBeGreaterThan(100);
      expect(seen.width).toBe(400);

      // The level the page meant, which is the whole reason this is not `--screenshot`.
      const levels = new Map(seen.console.map((one) => [one.text, one.level]));
      expect(levels.get("a fine thing")).toBe("log");
      expect(levels.get("a bad thing")).toBe("error");
      // And an uncaught exception is an error whatever the page thought it was doing.
      expect(
        seen.console.some((one) => one.level === "error" && one.text.includes("undefinedFunction")),
      ).toBe(true);
      // The request that did not come back.
      expect(seen.failed.some((one) => one.status === 404 && one.url.endsWith("/missing"))).toBe(
        true,
      );
    } finally {
      page.stop(true);
    }
  }, 120_000);

  test("a page that did not open is a failure, and so is a request nobody answered", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const nobody = closed.port ?? 0;
    await closed.stop(true);
    await expect(visit({ port: nobody, path: "/pricing" })).rejects.toThrow(
      "/pricing did not open: net::ERR_CONNECTION_REFUSED",
    );

    const page = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          `<!doctype html><html><body><script>
             fetch("http://127.0.0.1:${nobody}/api").catch(() => {});
             const off = new AbortController();
             fetch("/slow", { signal: off.signal }).catch(() => {});
             off.abort();
             console.error(new Error("kaput"));
             console.error({ a: 1, b: "two" }, [1, 2], null, undefined, NaN);
           </script></body></html>`,
          { headers: { "content-type": "text/html" } },
        ),
    });
    try {
      // Windows asks a closed port several times over before it calls it refused.
      const seen = await visit({ port: page.port ?? 0, path: "/" }, { settleMs: 5_000 });
      expect(seen.failed).toEqual([{ url: `http://127.0.0.1:${nobody}/api`, status: 0 }]);
      const texts = seen.console.filter((one) => one.level === "error").map((one) => one.text);
      expect(texts[0]).toStartWith("Error: kaput\n");
      expect(texts[1]).toBe("{a: 1, b: two} [1, 2] null undefined NaN");
    } finally {
      page.stop(true);
    }
  }, 120_000);
});

describe("collect", () => {
  test("a console call, an exception, and a failed response", () => {
    const lines: PageConsoleLine[] = [];
    const failed: PageFailedRequest[] = [];
    collect(
      {
        method: "Runtime.consoleAPICalled",
        params: { type: "warn", args: [{ value: "careful" }] },
      },
      lines,
      failed,
    );
    collect(
      { method: "Runtime.exceptionThrown", params: { exceptionDetails: { text: "boom" } } },
      lines,
      failed,
    );
    collect(
      { method: "Network.responseReceived", params: { response: { url: "/x", status: 500 } } },
      lines,
      failed,
    );
    // A response that came back fine is not a failure.
    collect(
      { method: "Network.responseReceived", params: { response: { url: "/y", status: 200 } } },
      lines,
      failed,
    );
    expect(lines).toEqual([
      { level: "warn", text: "careful" },
      { level: "error", text: "boom" },
    ]);
    expect(failed).toEqual([{ url: "/x", status: 500 }]);
  });

  test("an error says what it was, and a request that was called off did not fail", () => {
    const lines: PageConsoleLine[] = [];
    const failed: PageFailedRequest[] = [];
    const asked = new Map<string, string>();
    const hear = (method: string, params: Record<string, unknown>) =>
      collect({ method, params }, lines, failed, asked);
    const error = { type: "object", subtype: "error", description: "Error: kaput\n    at x" };
    hear("Runtime.consoleAPICalled", { type: "error", args: [error] });
    expect(lines).toEqual([{ level: "error", text: "Error: kaput\n    at x" }]);

    for (const [requestId, url] of Object.entries({ a: "/refused", b: "/off", c: "/404" })) {
      hear("Network.requestWillBeSent", { requestId, request: { url } });
    }
    hear("Network.loadingFailed", { requestId: "a" });
    hear("Network.loadingFailed", { requestId: "b", canceled: true });
    hear("Network.responseReceived", { requestId: "c", response: { url: "/404", status: 404 } });
    hear("Network.loadingFailed", { requestId: "c" });
    expect(failed).toEqual([
      { url: "/refused", status: 0 },
      { url: "/404", status: 404 },
    ]);
  });
});

/** A stand-in browser: enough of the DevTools protocol to be asked for a picture and not give one. */
describe.skipIf(process.platform === "win32")("a page or a browser that never answers", () => {
  const fakeBrowser = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), "perch-fake-browser-"));
    const path = join(dir, "browser.ts");
    writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
    return { path, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  };

  test("a page stuck in a loop fails the visit at its budget instead of holding the browser open", async () => {
    const browser = fakeBrowser(`
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request, self) {
          if (new URL(request.url).pathname === "/json/list")
            return Response.json([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:" + self.port + "/page" }]);
          return self.upgrade(request) ? undefined : new Response("");
        },
        websocket: {
          message(ws, raw) {
            const { id, method } = JSON.parse(String(raw));
            if (method !== "Page.captureScreenshot") ws.send(JSON.stringify({ id, result: {} }));
          },
        },
      });
      console.error("DevTools listening on ws://127.0.0.1:" + server.port + "/browser");
    `);
    try {
      await expect(
        visit({ port: 1, path: "/" }, { browser: browser.path, timeoutMs: 1_500, settleMs: 1 }),
      ).rejects.toThrow(/did not answer Page.captureScreenshot in time/);
    } finally {
      browser.dispose();
    }
  }, 15_000);

  test("the browser has gone before its profile is removed, whether it goes by itself or not", async () => {
    // It writes to its profile for as long as it is there, and takes its time about leaving.
    const browser = (leaving: string) =>
      fakeBrowser(`
        import { mkdirSync, writeFileSync } from "node:fs";
        const dir = process.argv.find((one) => one.startsWith("--user-data-dir=")).split("=")[1];
        writeFileSync(import.meta.dir + "/seen", dir + " " + process.pid);
        let n = 0;
        setInterval(() => { mkdirSync(dir, { recursive: true }); writeFileSync(dir + "/" + n++, ""); }, 1);
        process.on("SIGTERM", () => { ${leaving} });
        const server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch(request, self) {
            if (new URL(request.url).pathname === "/json/list")
              return Response.json([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:" + self.port + "/page" }]);
            return self.upgrade(request) ? undefined : new Response("");
          },
          websocket: {
            message(ws, raw) {
              const { id } = JSON.parse(String(raw));
              ws.send(JSON.stringify({ id, result: { data: "a picture" } }));
            },
          },
        });
        console.error("DevTools listening on ws://127.0.0.1:" + server.port + "/browser");
      `);
    for (const leaving of ["setTimeout(() => process.exit(0), 500)", ""]) {
      const one = browser(leaving);
      try {
        const seen = await visit({ port: 1, path: "/" }, { browser: one.path, settleMs: 1 });
        expect(seen.png).toBe("a picture");
        const [dir = "", pid] = readFileSync(join(dirname(one.path), "seen"), "utf8").split(" ");
        expect(() => process.kill(Number(pid), 0)).toThrow();
        expect(existsSync(dir)).toBe(false);
      } finally {
        one.dispose();
      }
    }
  }, 30_000);

  test("a browser that says nothing at all is given up on", async () => {
    const browser = fakeBrowser("await Bun.sleep(60_000);");
    try {
      await expect(
        visit({ port: 1, path: "/" }, { browser: browser.path, timeoutMs: 500 }),
      ).rejects.toThrow(/did not start in time/);
    } finally {
      browser.dispose();
    }
  }, 15_000);
});
