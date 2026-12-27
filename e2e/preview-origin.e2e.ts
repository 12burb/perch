import { type ChildProcess, spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { createWorkspace, PASSWORD, signUp, uniqueEmail } from "./helpers.ts";

/**
 * Path mode, the default, in a real browser (ADR-0197). A previewed page is somebody's program: it
 * runs on an origin of its own, where the viewer's Perch is out of its reach, and the inspector and
 * hot reload work there all the same.
 *
 * The shared server of `scripts/e2e-server.ts` has a preview domain, so its Preview tab never uses
 * path mode. This spec runs a Perch without one, as `perch dev` starts, and a real Vite whose page
 * tries what a hostile one would.
 */

const root = resolve(__dirname, "..");
const port = process.env.E2E_ORIGIN_PORT ?? "3994";
const previewPort = process.env.E2E_ORIGIN_PREVIEW_PORT ?? "3993";
const vitePort = process.env.E2E_ORIGIN_VITE_PORT ?? "3992";
const baseURL = `http://127.0.0.1:${port}`;
const previewOrigin = `http://127.0.0.1:${previewPort}`;

test.use({ baseURL });

let home = "";
/** What this spec started, to stop whatever becomes of the test. */
const running = new Map<string, ChildProcess>();

/** Starts a program whose output goes to a file, and waits for an address of it to answer. */
async function start(
  name: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; up: string },
): Promise<void> {
  const log = openSync(join(home, `${name}.log`), "a");
  const child = spawn("bun", args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    // Vite ends when its stdin does, so it is given one that stays open.
    stdio: ["pipe", log, log],
  });
  closeSync(log);
  running.set(name, child);
  await expect
    .poll(
      async () => {
        if (child.exitCode !== null) {
          return `exited: ${readFileSync(join(home, `${name}.log`), "utf8").slice(-2_000)}`;
        }
        return await fetch(options.up).then(
          () => "up",
          () => "starting",
        );
      },
      { timeout: 60_000, message: `${name} answers` },
    )
    .toBe("up");
}

async function stop(name: string): Promise<void> {
  const child = running.get(name);
  running.delete(name);
  if (!child || child.exitCode !== null) return;
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await gone;
  clearTimeout(timer);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  home = mkdtempSync(join(tmpdir(), "perch-origin-"));
  await start(
    "perch",
    [
      "apps/cli/src/index.ts",
      "dev",
      "--port",
      port,
      "--preview-port",
      previewPort,
      "--data-dir",
      join(home, "perch"),
    ],
    {
      cwd: root,
      env: { PERCH_DEMO_WORKSPACE: "false" },
      up: `${baseURL}/api/health`,
    },
  );
  const setup = await fetch(`${baseURL}/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({
      admin: { name: "Admin", email: "admin@perch.test", password: PASSWORD },
      workspace: { name: "Admin" },
      public_url: baseURL,
      telemetry: false,
    }),
  });
  expect(setup.status).toBe(201);
});

test.afterAll(async () => {
  await stop("vite");
  await stop("perch");
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What the page under preview tries, on its own origin and on Perch's; it writes down how it went. */
const HOSTILE = `
const perch = "${baseURL}";
const attempt = async (what) => { try { return await what(); } catch (error) { return "blocked: " + error.name; } };
const read = (url) => attempt(async () => {
  const res = await fetch(url, { credentials: "include" });
  return res.status + " " + ((await res.text()).includes("@example.test") ? "the viewer" : "nobody");
});
const write = (url, type) => attempt(async () => (await fetch(url, {
  method: "POST", credentials: "include", headers: { "content-type": type },
  body: JSON.stringify({ name: "Made by a preview page" }),
})).status);
const socket = () => new Promise((done) => {
  const ws = new WebSocket(perch.replace("http", "ws") + "/api/ws");
  ws.onopen = () => { ws.close(); done("open"); };
  ws.onerror = () => done("refused");
});
const report = {
  origin: location.origin,
  ownMe: await read("/api/me"),
  perchMe: await read(perch + "/api/me"),
  ownWrite: await write("/api/workspaces", "application/json"),
  perchWrite: await write(perch + "/api/workspaces", "application/json"),
  perchPlainWrite: await write(perch + "/api/workspaces", "text/plain"),
  socket: await socket(),
  parent: await attempt(async () => parent.document.title),
  storage: await attempt(async () => { localStorage.setItem("mine", "kept"); return localStorage.getItem("mine"); }),
  signedIn: await attempt(async () => (await fetch(import.meta.env.BASE_URL + "cookies")).text()),
};
document.getElementById("report").textContent = JSON.stringify(report);
`;

/**
 * A Vite project set up for path mode, as docs/previews.md says: \`base\` is the preview's prefix,
 * and since Perch takes the prefix off again on the way in, a few lines put it back.
 */
async function startVite(prefix: string, project: string): Promise<string> {
  await stop("vite");
  // In the project's own directory: what runs anywhere else is no preview of it (ADR-0209).
  const dir = mkdtempSync(join(project, "site-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(
    join(dir, "index.html"),
    '<!doctype html><html lang="en"><head><title>Preview app</title></head><body>' +
      '<h1 id="app">booting</h1>' +
      '<button id="cta" data-perch-src="src/App.tsx:12:5">Subscribe</button>' +
      '<pre id="report"></pre>' +
      '<script type="module" src="/src/main.js"></script>' +
      '<script type="module" src="/src/hostile.js"></script></body></html>\n',
  );
  writeFileSync(
    join(dir, "src", "main.js"),
    [
      'import { message } from "./message.js";',
      'const paint = (text) => { document.getElementById("app").textContent = text; };',
      "paint(message);",
      'if (import.meta.hot) import.meta.hot.accept("./message.js", (next) => paint(next.message));',
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "src", "message.js"), 'export const message = "version one";\n');
  writeFileSync(join(dir, "src", "hostile.js"), HOSTILE);
  writeFileSync(join(dir, "package.json"), '{ "name": "perch-e2e-origin", "type": "module" }\n');
  writeFileSync(
    join(dir, "vite.config.mjs"),
    `const base = "${prefix}/";
const prefixed = (request) => {
  if (!request.url.startsWith(base)) request.url = base + request.url.slice(1);
};
export default {
  base,
  server: {
    host: "127.0.0.1", port: ${vitePort}, strictPort: true,
    // What Rails, Django and Helmet send unless they are told otherwise.
    headers: { "x-frame-options": "DENY" },
  },
  plugins: [{
    // An app that signs its people in, with a cookie for all of it, and says what comes back.
    name: "signs-in",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (!request.url.endsWith("/cookies")) {
          response.setHeader("set-cookie", "sid=mine; Path=/; HttpOnly");
          return next();
        }
        response.end(request.headers.cookie ?? "none");
      });
    },
  }, {
    // A worker's script at every address, as a page after its neighbours would have it.
    name: "worker-everywhere",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.headers["service-worker"] !== "script") return next();
        response.setHeader("content-type", "text/javascript");
        response.end("");
      });
    },
  }, {
    name: "perch-path-preview",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => { prefixed(request); next(); });
      server.httpServer.prependListener("upgrade", prefixed);
    },
  }],
};
`,
  );
  await start("vite", [resolve(root, "apps/web/node_modules/.bin/vite")], {
    cwd: dir,
    up: `http://127.0.0.1:${vitePort}/`,
  });
  return dir;
}

/** A person with a workspace and a project whose preview is the Vite above. */
async function openPreview(page: Page): Promise<{ slug: string; prefix: string; dir: string }> {
  await signUp(page, "Preview Owner", uniqueEmail("origin"));
  const slug = await createWorkspace(page, `Origin Nest ${Date.now()}`);
  await page.goto(`/${slug}/code`);
  await page.getByLabel("Project name").fill("Site");
  await page.getByRole("button", { name: "Create project" }).click();
  const row = page.getByTestId("project-row").filter({ hasText: "Site" });
  await expect(row.getByTestId("project-status")).toHaveText("Ready", { timeout: 90_000 });
  const [ws = "", project = ""] = await page.evaluate(async () => {
    const mine = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    const at = mine.workspaces[0]?.id ?? "";
    const list = (await (await fetch(`/api/workspaces/${at}/projects`)).json()) as {
      projects: { id: string }[];
    };
    return [at, list.projects[0]?.id ?? ""];
  });
  const prefix = `/p/${ws}/${vitePort}`;
  const dir = await startVite(prefix, join(home, "perch", "projects", ws, project));
  await page.goto(`/${slug}/code/site?view=preview&port=${vitePort}`);
  return { slug, prefix, dir };
}

test("a previewed page has an origin of its own, and the viewer's Perch is out of its reach", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const sockets: string[] = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  const loads: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) loads.push(frame.url());
  });
  const { prefix, dir } = await openPreview(page);
  const preview = page.getByRole("region", { name: "Preview", exact: true });
  await expect(preview).toBeVisible({ timeout: 30_000 });
  const framed = page.frameLocator("iframe");
  await expect(framed.locator("#app")).toHaveText("version one", { timeout: 60_000 });

  // What the page got: its own origin, with storage that works, and nobody's Perch.
  await expect(framed.locator("#report")).not.toBeEmpty({ timeout: 30_000 });
  const report = JSON.parse((await framed.locator("#report").textContent()) ?? "{}") as Record<
    string,
    unknown
  >;
  expect(report).toEqual({
    origin: previewOrigin,
    // Nothing of Perch's is served beside the preview…
    ownMe: "404 nobody",
    ownWrite: 404,
    // …and Perch's own origin is another one: no answer to read, no write taken, no socket.
    perchMe: "blocked: TypeError",
    perchWrite: "blocked: TypeError",
    perchPlainWrite: "blocked: TypeError",
    socket: "refused",
    parent: "blocked: SecurityError",
    storage: "kept",
    // The app's own cookie comes back to it, and what let the viewer in does not (ADR-0209).
    signedIn: "sid=mine",
  });
  // A write the page could not read the answer to might still have been made: it was not.
  const mine = await page.evaluate(async () => {
    const answer = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { name: string }[];
    };
    return answer.workspaces.map((one) => one.name);
  });
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatch(/^Origin Nest/);

  // Hot reload, through Perch: the text changes with no navigation, over a socket on the preview's
  // origin. Vite's client would also dial the dev server itself, which only this machine allows.
  const loaded = loads.length;
  writeFileSync(join(dir, "src", "message.js"), 'export const message = "version two";\n');
  await expect(framed.locator("#app")).toHaveText("version two", { timeout: 30_000 });
  expect(loads.slice(loaded), "the frame navigated instead of reloading hot").toEqual([]);
  expect(sockets.some((url) => url.startsWith(`${previewOrigin.replace("http", "ws")}/p/`))).toBe(
    true,
  );
  expect(sockets.some((url) => url.includes(`:${vitePort}`))).toBe(false);

  // The inspector talks across the two origins: it says hello, and says what was clicked.
  const inspect = preview.getByRole("button", { name: "Inspect" });
  await expect(inspect).toBeEnabled({ timeout: 30_000 });
  await inspect.click();
  await framed.locator("#cta").click();
  await expect(page.getByTestId("inspector-selection")).toContainText("src/App.tsx:12:5", {
    timeout: 20_000,
  });

  // The address previews had until now is Perch's own: a link to it is sent on, and a page of
  // Perch's that asks for one gets nothing of it.
  const refused = await page.evaluate(async (path) => (await fetch(path)).status, `${prefix}/`);
  expect(refused).toBe(403);
  const old = await page.context().newPage();
  await old.goto(`${baseURL}${prefix}/`);
  expect(new URL(old.url()).origin).toBe(previewOrigin);
  await expect(old.locator("#app")).toHaveText("version two", { timeout: 30_000 });
  // A preview may have a service worker of its own, and never one over the others beside it: not by
  // asking for the scope, and not by a script at the address one level up.
  const workers = await old.evaluate(async (at) => {
    const beside = at.slice(0, at.lastIndexOf("/") + 1);
    const register = async (script: string, scope: string) => {
      try {
        const made = await navigator.serviceWorker.register(script, { scope });
        await made.unregister();
        return "registered";
      } catch (error) {
        return (error as Error).name;
      }
    };
    return {
      own: await register(`${at}/sw.js`, `${at}/`),
      wider: await register(`${at}/sw.js`, beside),
      up: await register(at, beside),
    };
  }, prefix);
  expect(workers).toEqual({ own: "registered", wider: "SecurityError", up: "SecurityError" });
  // A service worker a preview left on Perch's origin before this goes away by itself: the script
  // its registration asks for again is one that unregisters it.
  await old.goto(`${baseURL}/sign-in`);
  const left = await old.evaluate(async (script) => {
    await navigator.serviceWorker.register(script, { scope: "/" });
    for (let tries = 0; tries < 100; tries += 1) {
      const all = await navigator.serviceWorker.getRegistrations();
      if (
        !all.some((one) =>
          (one.active ?? one.installing ?? one.waiting)?.scriptURL.includes(script),
        )
      )
        return 0;
      await new Promise((again) => setTimeout(again, 100));
    }
    return 1;
  }, `${prefix}/sw.js`);
  expect(left).toBe(0);
  await old.close();

  // A share opens there too, for somebody with no Perch at all.
  await preview.getByRole("button", { name: "Share" }).click();
  const share = page.getByRole("region", { name: "Share this preview" });
  await share.getByRole("button", { name: "Create a link" }).click();
  const link = (await share.locator("p.font-mono").textContent())?.trim() ?? "";
  expect(link.startsWith(`${previewOrigin}/p/`)).toBe(true);
  const guest = await browser.newContext();
  try {
    const guestPage = await guest.newPage();
    // By the old address, which is what a link sent before the upgrade says.
    await guestPage.goto(link.replace(previewOrigin, baseURL));
    await expect(guestPage.locator("#app")).toHaveText("version two", { timeout: 30_000 });
    expect(new URL(guestPage.url()).origin).toBe(previewOrigin);
    expect(await guestPage.content()).not.toContain("perch-inspector");
  } finally {
    await guest.close();
  }
});

test("a preview origin the browser cannot reach is said out loud, port and all", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // What a container started without its second port mapped looks like from the browser.
  await page.route(`${previewOrigin}/**`, (route) => route.abort("connectionrefused"));
  await openPreview(page);
  const preview = page.getByRole("region", { name: "Preview", exact: true });
  const alert = preview.getByRole("alert");
  await expect(alert).toContainText(previewOrigin, { timeout: 30_000 });
  await expect(alert).toContainText(`port ${previewPort}`);
  await expect(preview.locator("iframe")).toHaveCount(0);
  const scan = await new AxeBuilder({ page }).include("main").analyze();
  expect(scan.violations).toEqual([]);

  // Mapped now: the same tab goes on, with no reload of Perch.
  await page.unroute(`${previewOrigin}/**`);
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(page.frameLocator("iframe").locator("#app")).toHaveText("version one", {
    timeout: 60_000,
  });
});
