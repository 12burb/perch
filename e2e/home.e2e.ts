import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  actionsOf,
  createWorkspace,
  isMobile,
  PASSWORD,
  secondBrowser,
  signUp,
  uniqueEmail,
} from "./helpers.ts";

/**
 * Home, its sidebar and a channel's header (spec §4, §5.2; ADR-0215), the way two people use them:
 * writing to each other, a private channel, what waits for whom, and what was kept for later. At a
 * phone's width as well, where the sidebar is a sheet and a finger is 44 px wide.
 */

/** Somebody else in the first person's workspace, in a browser of their own, on Home. */
async function joined(page: Page, browser: Browser, name: string): Promise<Page> {
  const email = uniqueEmail(name.toLowerCase());
  const accept = await page.evaluate(async (email: string) => {
    const { workspaces } = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    const invited = await fetch(`/api/workspaces/${workspaces[0]?.id}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, role: "member" }),
    });
    return ((await invited.json()) as { accept_url: string }).accept_url;
  }, email);
  const other = await secondBrowser(browser);
  if (page.viewportSize())
    await other.setViewportSize(page.viewportSize() ?? { width: 0, height: 0 });
  await other.goto(new URL(accept).pathname);
  await other.getByRole("link", { name: "Create an account to accept" }).click();
  await other.getByLabel("Name").fill(name);
  await other.getByLabel("Email").fill(email);
  await other.getByLabel("Password").fill(PASSWORD);
  await other.getByRole("button", { name: "Create account" }).click();
  await other.getByRole("button", { name: "Accept invite" }).click();
  await expect(other).toHaveURL(/\/home$/);
  return other;
}

/** Calls the api as whoever is signed in on this page, in their first workspace. */
function call(page: Page, path: string, body?: unknown): Promise<{ id: string }> {
  return page.evaluate(
    async ({ path, body }) => {
      const { workspaces } = (await (await fetch("/api/workspaces")).json()) as {
        workspaces: { id: string }[];
      };
      const res = await fetch(`/api/workspaces/${workspaces[0]?.id}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      return (await res.json()) as { id: string };
    },
    { path, body },
  );
}

test("two people write to each other, by name on both sides", async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  const sidebar = async (who: Page) => {
    if (mobile) await who.getByRole("button", { name: "Toggle sidebar" }).click();
  };
  await signUp(page, "Dana", uniqueEmail("dana"));
  const slug = await createWorkspace(page, "Pair Nest");
  const robin = await joined(page, browser, "Robin");

  await page.getByRole("main").getByRole("button", { name: "New message" }).click();
  const asking = page.getByRole("dialog", { name: "New message" });
  await asking.getByLabel("Find somebody").fill("rob");
  await asking.getByRole("checkbox", { name: /Robin/ }).check();
  const scan = await new AxeBuilder({ page }).include("[role=dialog]").analyze();
  expect(scan.violations).toEqual([]);
  await asking.getByRole("button", { name: "Write to them" }).click();
  await expect(page.getByRole("region", { name: "Robin", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const composer = page.getByRole("textbox", { name: "Say something to Robin" });
  await composer.fill("are you there?");
  await composer.press("Enter");

  // Robin is on Home, and nobody told that page to look again: the badge is on the bar, and the
  // sidebar has the room under Dana's name.
  const bar = mobile
    ? robin.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: /Home/ })
    : robin.getByRole("tab", { name: /Home/ });
  await expect(bar).toContainText("1", { timeout: 30_000 });
  await sidebar(robin);
  const row = robin.getByRole("link", { name: /^Dana/ });
  await expect(row).toContainText("1");
  await expect(robin.getByText("#Private")).toHaveCount(0);

  // Following it loads no page, and on a phone the sheet is out of the way without being told.
  await robin.evaluate(() => Object.assign(window, { stayed: true }));
  await row.click();
  const theirs = robin.getByRole("region", { name: "Dana", exact: true });
  await expect(theirs.getByText("are you there?")).toBeVisible({ timeout: 30_000 });
  await expect(robin.getByRole("dialog")).toHaveCount(0);
  expect(await robin.evaluate(() => Reflect.get(window, "stayed"))).toBe(true);
  // It has been read, and the bar says so.
  await expect(bar).not.toContainText("1", { timeout: 30_000 });

  // One sees that the other is writing.
  await robin.getByRole("textbox", { name: "Say something to Dana" }).pressSequentially("ye");
  await expect(page.getByTestId("typing")).toHaveText("Robin is writing…", { timeout: 10_000 });

  // The same two people have the one conversation, whoever asks for it.
  const url = new URL(robin.url()).pathname;
  await robin.goto(`/${slug}/home`);
  await robin.getByRole("main").getByRole("button", { name: "New message" }).click();
  await robin.getByRole("checkbox", { name: /Dana/ }).check();
  await robin.getByRole("button", { name: "Write to them" }).click();
  await expect(robin).toHaveURL(new RegExp(`${url}$`), { timeout: 30_000 });
  // What was half written is there, and is Robin's alone.
  await expect(robin.getByRole("textbox", { name: "Say something to Dana" })).toHaveValue("ye");
  await robin.context().close();
});

test("a private channel is given people from its header, however many there are", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = isMobile(info.project.name);
  await signUp(page, "Dana", uniqueEmail("dana"));
  const slug = await createWorkspace(page, "Hiring Nest");
  const robin = await joined(page, browser, "Robin");

  const made = await call(page, "/channels", { type: "private", name: "hiring" });
  await page.goto(`/${slug}/home/${made.id}`);
  const channel = page.getByRole("region", { name: "#hiring" });
  await channel.getByTestId("channel-members").click();
  const people = page.getByRole("dialog", { name: "Who is in #hiring" });
  await expect(people.getByTestId("member")).toHaveText(["Dana"]);
  await people.getByRole("checkbox", { name: /Robin/ }).check();
  await people.getByRole("button", { name: "Add 1" }).click();
  await expect(people.getByTestId("member")).toContainText(["Dana", "Robin"], { timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(channel.getByTestId("channel-members")).toHaveText("2 in here");

  // Robin has it in the sidebar without asking for the page again.
  if (mobile) await robin.getByRole("button", { name: "Toggle sidebar" }).click();
  await robin.getByRole("link", { name: "#hiring" }).click({ timeout: 30_000 });
  const theirs = robin.getByRole("region", { name: "#hiring" });
  await expect(theirs).toBeVisible();
  // The list of people is not on the page, so the page is for what is said.
  const flow = await robin.getByRole("log", { name: "Messages in #hiring" }).boundingBox();
  expect(flow?.height ?? 0).toBeGreaterThan(200);
  const box = robin.getByRole("textbox", { name: "Say something in #hiring" });
  await expect(box).toBeInViewport();

  if (mobile) {
    // A finger finds every button there is.
    const small = await robin.getByRole("main").evaluate((main) =>
      [...main.querySelectorAll("button")]
        .filter((one) => one.getClientRects().length > 0)
        .map((one) => ({
          name: one.getAttribute("aria-label") ?? one.textContent,
          height: Math.round(one.getBoundingClientRect().height),
        }))
        .filter((one) => one.height < 44),
    );
    expect(small).toEqual([]);
  }

  // Leaving one that nobody finds by themselves is asked about.
  await theirs.getByRole("button", { name: "Leave" }).click();
  const asked = robin.getByRole("dialog", { name: "Leave #hiring?" });
  await asked.getByRole("button", { name: "Leave" }).click();
  await expect(robin).toHaveURL(new RegExp(`/${slug}/home$`), { timeout: 30_000 });
  await robin.context().close();
});

test("what was kept is found again, and a message becomes a work item", async ({ page }, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  await signUp(page, "Dana", uniqueEmail("dana"));
  const slug = await createWorkspace(page, "Later Nest");
  await call(page, "/projects", { source: "empty", name: "Site" });
  const channel = await call(page, "/channels", { type: "public", name: "general" });
  await call(page, `/channels/${channel.id}/messages`, { text: "the save button does nothing" });
  await page.goto(`/${slug}/home/${channel.id}`);
  const flow = page.getByRole("log", { name: "Messages in #general" });
  const message = flow.getByTestId("message").filter({ hasText: "does nothing" });
  await expect(message).toBeVisible({ timeout: 30_000 });
  await (await actionsOf(message)).getByRole("button", { name: "Save for later" }).click();
  await expect(message.getByText("Saved")).toBeVisible();
  await (await actionsOf(message)).getByRole("button", { name: "Pin", exact: true }).click();
  await expect(message.getByText("Pinned")).toBeVisible();

  // Later, in the sidebar, leads back to it.
  await page.goto(`/${slug}/home`);
  if (mobile) await page.getByRole("button", { name: "Toggle sidebar" }).click();
  await page.getByRole("link", { name: "Dana: the save button does nothing" }).click();
  await expect(message).toBeVisible({ timeout: 30_000 });

  // And so does what is pinned, from the header.
  await page
    .getByRole("region", { name: "#general" })
    .getByRole("button", { name: "Pinned" })
    .click();
  const pinned = page.getByRole("dialog", { name: "Pinned in #general" });
  await pinned.getByRole("link", { name: /the save button/ }).click();
  await expect(pinned).toBeHidden();

  await (await actionsOf(message)).getByRole("button", { name: "Create work item" }).click();
  const asking = page.getByRole("dialog", { name: "Create work item" });
  await expect(asking.getByLabel("Title")).toHaveValue("the save button does nothing");
  await asking.getByRole("button", { name: "Create", exact: true }).click();
  await asking.getByRole("link", { name: "Open it" }).click({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`/${slug}/work\\?`));
  await expect(page.getByText("the save button does nothing").first()).toBeVisible({
    timeout: 30_000,
  });
});
