import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createWorkspace, signUp, uniqueEmail } from "./helpers.ts";
import { serveVite, stopVite } from "./vite.ts";

/**
 * Task 1.18 (spec §5.6): the Preview tab. A real Vite dev server runs in the project's directory
 * (vite.ts); this spec watches it through Perch in both modes, edits one of its
 * modules and waits for the page to change without a reload — which is HMR and nothing else — and
 * shares a link that opens with no Perch session at all.
 *
 * Perch answers on `perch.localhost` and previews on `<port>--<slug>.perch.localhost`, which the
 * browser resolves by itself — the same shape as a real instance behind wildcard DNS.
 */

const VITE_PORT = Number(process.env.E2E_VITE_PORT ?? "3997");
/** Where scripts/e2e-server.ts wrote the Vite app; the same fixed path on both sides. */
const VITE_DIR = process.env.E2E_VITE_DIR ?? join(tmpdir(), "perch-e2e-preview-app");
const DOMAIN = process.env.E2E_PREVIEW_DOMAIN ?? "perch.localhost";
const APP_PORT = new URL(process.env.E2E_BASE_URL ?? "http://perch.localhost:3999").port;
/** Path mode's listener (scripts/e2e-server.ts), on the host Perch is on. */
const PATH_ORIGIN = `http://${DOMAIN}:${process.env.E2E_PREVIEW_PORT ?? "3996"}`;

test.afterEach(stopVite);

test("a dev server runs in the Preview tab, hot-reloads, and shares by link", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  // Every socket the page opens, so the HMR assertion cannot be satisfied by Vite's own fallback:
  // its client retries straight at the dev server when the proxied socket fails, which would work
  // here only because the browser happens to share a machine with it.
  const sockets: string[] = [];
  // Vite's says `connected` once it is open, and tells a page nothing of what changed before that.
  let live = false;
  page.on("websocket", (ws) => {
    sockets.push(ws.url());
    ws.on("framereceived", ({ payload }) => {
      if (ws.url().includes(`${VITE_PORT}--`) && payload.includes('"connected"')) live = true;
    });
  });
  // Every navigation of the preview's own frame: the member ticket the ports poll mints must not
  // turn into a reload every four seconds (ADR-0169), and HMR is a change with no navigation.
  const loads: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame.url().includes(`${VITE_PORT}--`)) loads.push(frame.url());
  });
  const email = uniqueEmail("preview");
  await signUp(page, "Preview Owner", email);
  const slug = await createWorkspace(page, "Preview Nest");

  // A project to hang the preview on, and the dev server that is its own.
  await page.goto(`/${slug}/code`);
  await page.getByLabel("Project name").fill("Site");
  await page.getByRole("button", { name: "Create project" }).click();
  const row = page.getByTestId("project-row").filter({ hasText: "Site" });
  await expect(row.getByTestId("project-status")).toHaveText("Ready", { timeout: 90_000 });
  await page.getByRole("link", { name: "Site" }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: "Site" })).toBeVisible();

  await serveVite(page, slug, "site");

  // The Preview tab, by URL: ⌘⇧P does the same from the keyboard.
  await page.goto(`/${slug}/code/site?view=preview&port=${VITE_PORT}`);
  const preview = page.getByRole("region", { name: "Preview", exact: true });
  await expect(preview).toBeVisible({ timeout: 30_000 });

  // Wildcard mode: the iframe is on the preview's own hostname, and the dev server answers.
  const frame = preview.locator("iframe");
  await expect(frame).toHaveAttribute(
    "src",
    new RegExp(`^http://${VITE_PORT}--${slug}\\.${DOMAIN.replace(/\\./g, "\\\\.")}:${APP_PORT}/`),
  );
  const app = page.frameLocator("iframe").locator("#app");
  await expect(app).toHaveText(/^version (one|two)$/, { timeout: 60_000 });

  // HMR: change a module the page accepts hot; the text changes with no reload. Which way round
  // depends on what a previous run left behind, so the edit is always to the other one.
  const before = (await app.textContent())?.trim() ?? "";
  const after = before === "version one" ? "version two" : "version one";
  const loaded = loads.length;
  await expect.poll(() => live, { timeout: 30_000, message: "HMR is connected" }).toBe(true);
  writeFileSync(join(VITE_DIR, "src", "message.js"), `export const message = "${after}";\n`);
  await expect(app).toHaveText(after, { timeout: 30_000 });
  // Two of the ports poll's four-second intervals with the frame left alone: a reload in that
  // window is the poll's fresh ticket turning into a navigation, which is the bug ADR-0169 fixed.
  await page.waitForTimeout(9_000);
  expect(loads.slice(loaded), "the preview frame navigated after it had loaded").toEqual([]);
  // …and it came through Perch: the socket is on the preview's hostname, and the dev server was
  // never reached directly.
  expect(sockets.some((url) => url.includes(`${VITE_PORT}--${slug}.${DOMAIN}`))).toBe(true);
  expect(sockets.some((url) => url.includes(`127.0.0.1:${VITE_PORT}`))).toBe(false);

  // Path mode: the same dev server with no DNS at all, on an origin that is not Perch's (ADR-0197).
  // Asked for at the address it used to have there, which sends a browser on and tells a page no.
  const pathMode = await page.evaluate(async (port: number) => {
    const ws = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    const path = `/p/${ws.workspaces[0]?.id ?? ""}/${port}/`;
    return { path, fetched: (await fetch(path)).status };
  }, VITE_PORT);
  expect(pathMode.fetched).toBe(403);
  const pathPage = await page.context().newPage();
  const opened = await pathPage.goto(pathMode.path);
  expect(opened?.status()).toBe(200);
  expect(pathPage.url()).toBe(`${PATH_ORIGIN}${pathMode.path}`);
  await expect(pathPage.locator("#app")).toBeAttached();
  await pathPage.close();

  if (info.project.name !== "mobile") {
    // The viewport presets size the frame rather than the window (spec §5.6).
    await preview.getByLabel("Viewport").selectOption("phone");
    await expect(frame).toHaveJSProperty("clientWidth", 390);
    await preview.getByLabel("Viewport").selectOption("fit");
  }

  // Share: a link anyone can open, shown once.
  await preview.getByRole("button", { name: "Share" }).click();
  const share = page.getByRole("region", { name: "Share this preview" });
  await expect(share).toBeVisible();
  await share.getByRole("button", { name: "Create a link" }).click();
  const link = share.locator("p.font-mono");
  await expect(link).toBeVisible();
  const url = (await link.textContent())?.trim() ?? "";
  expect(url).toContain("perch_share=");

  // A browser that has never seen Perch opens it, and gets the dev server's own page.
  const guest = await browser.newContext();
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto(url);
    await expect(guestPage.locator("#app")).toHaveText(/version (one|two)/, { timeout: 30_000 });
    // §5.6: a share never carries the inspector — neither the injected script nor its source.
    // (`data-perch-src` is the app's own markup, put there by the dev plugin, so a guest sees it
    // exactly as the dev server serves it; what a share must not get is anything Perch added.)
    const html = await guestPage.content();
    expect(html).not.toContain("perch-inspector");
    const refused = await guestPage.evaluate(async () => {
      const res = await fetch("/__perch/inspector.js?nonce=x");
      return res.status;
    });
    expect(refused).toBeGreaterThanOrEqual(400);
  } finally {
    await guest.close();
  }

  // Revoking closes it for everyone holding the link.
  await share
    .getByRole("button", { name: /^Revoke/ })
    .first()
    .click();
  const revoked = await browser.newContext();
  try {
    const revokedPage = await revoked.newPage();
    // A browser, so the preview hostname resolves the way it does for everybody else.
    const answer = await revokedPage.goto(url);
    expect(answer?.status()).toBe(403);
  } finally {
    await revoked.close();
  }

  const scan = await new AxeBuilder({ page })
    .include("main")
    // The iframe is the dev server's page, not Perch's, and is audited on its own terms.
    .exclude("iframe")
    .analyze();
  expect(scan.violations).toEqual([]);
});

test("a member's open preview goes on past its ticket, and ends with the session", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // The tab's own clock, so that a quarter of an hour does not have to be waited for.
  await page.clock.install();
  await signUp(page, "Preview Watcher", uniqueEmail("preview-long"));
  const slug = await createWorkspace(page, "Long Preview Nest");
  await page.goto(`/${slug}/code`);
  await page.getByLabel("Project name").fill("Site");
  await page.getByRole("button", { name: "Create project" }).click();
  const row = page.getByTestId("project-row").filter({ hasText: "Site" });
  await expect(row.getByTestId("project-status")).toHaveText("Ready", { timeout: 90_000 });
  await serveVite(page, slug, "site");
  await page.goto(`/${slug}/code/site?view=preview&port=${VITE_PORT}`);
  const app = page.frameLocator("iframe").locator("#app");
  await expect(app).toHaveText(/^version (one|two)$/, { timeout: 60_000 });

  // What the page asks for by itself, on its own hostname: its data, the next module of a hot reload.
  const host = `${VITE_PORT}--${slug}.${DOMAIN}`;
  const frame = page.frames().find((one) => one.url().includes(host));
  const asks = () => frame?.evaluate(async () => (await fetch("/src/message.js")).status);
  expect(await asks()).toBe(200);
  // A quarter of an hour on, the browser has dropped the cookie the first ticket became…
  const ticket = { name: "perch_preview_ticket", domain: host };
  await page.context().clearCookies(ticket);
  expect(await asks()).toBe(404);
  // …and by then the tab has long handed over a newer one, with the page left as it was.
  await frame?.evaluate(() => Reflect.set(window, "untouched", true));
  await page.clock.fastForward("05:00");
  await expect.poll(asks, { timeout: 20_000 }).toBe(200);
  expect(await frame?.evaluate(() => Reflect.get(window, "untouched"))).toBe(true);

  // Signed out elsewhere, there is no newer one, and the one it has is worth nothing.
  const out = await page.evaluate(async () => {
    const res = await fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    return res.status;
  });
  expect(out).toBe(200);
  expect(await asks()).toBe(404);
});
