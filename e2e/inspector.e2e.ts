import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { createWorkspace, signUp, uniqueEmail } from "./helpers.ts";
import { serveVite, stopVite, viteFile } from "./vite.ts";

/**
 * Task 2.16 (spec §5.6, §11): the inspector. The acceptance §11 names is the whole of it — click a
 * button in Preview, type "make this primary", and the edit lands in the right file.
 *
 * Everything between those two ends is real: the proxy injects the client into the page because the
 * request came from a member's pane, the client reports what was clicked with the `data-perch-src`
 * the dev plugin wrote, the pane turns that into a context chip, and the chip rides the next turn
 * so the agent knows which file to open. The second test is the other way from an element to its file:
 * the dev plugin tags a page made of JSX, and what is typed in the panel is written where it says.
 */

// A phone's size, touch and all, without its scale. From Chromium 159 on, a scale that is emulated gives
// a frame in a process of its own, as the preview is, the wrong width, and no click arrives in it. A
// phone that has its scale instead of emulating one is not affected.
test.use({ deviceScaleFactor: 1 });

const VITE_PORT = Number(process.env.E2E_VITE_PORT ?? "3997");

test.afterEach(stopVite);

/** Reads a file of the project the page is in, having written it first when there is something to. */
function projectFile(page: Page, path: string, content?: string): Promise<string> {
  return page.evaluate(
    async (asked) => {
      const mine = (await (await fetch("/api/workspaces")).json()) as {
        workspaces: { id: string }[];
      };
      const ws = mine.workspaces[0]?.id ?? "";
      const list = (await (await fetch(`/api/workspaces/${ws}/projects`)).json()) as {
        projects: { id: string; key: string }[];
      };
      const project = list.projects.find((one) => one.key === "site")?.id ?? "";
      const files = `/api/workspaces/${ws}/projects/${project}/fs`;
      if (asked.content !== undefined) {
        const written = await fetch(`${files}/write`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(asked),
        });
        if (!written.ok) return `HTTP ${written.status}`;
      }
      const read = await fetch(`${files}/read?path=${encodeURIComponent(asked.path)}`);
      return read.ok
        ? (((await read.json()) as { content?: string }).content ?? "")
        : `HTTP ${read.status}`;
    },
    { path, ...(content === undefined ? {} : { content }) },
  );
}

/** Somebody's new project, ready, and the slug of the workspace it is in. */
async function newSite(page: Page, workspace: string): Promise<string> {
  await signUp(page, "Inspector Owner", uniqueEmail("inspect"));
  const slug = await createWorkspace(page, workspace);
  await page.goto(`/${slug}/code`);
  await page.getByLabel("Project name").fill("Site");
  await page.getByRole("button", { name: "Create project" }).click();
  const row = page.getByTestId("project-row").filter({ hasText: "Site" });
  await expect(row.getByTestId("project-status")).toHaveText("Ready", { timeout: 90_000 });
  return slug;
}

test("click a button in Preview, ask for a change, and the edit lands in the right file", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const slug = await newSite(page, "Inspect Nest");

  // The file the dev plugin's tag points at. It exists before the session starts, so what the
  // agent does to it is an edit and the assertion at the end is about content, not creation.
  const app = "export const App = () => null;\n";
  expect(await projectFile(page, "src/App.tsx", app)).toBe(app);

  await serveVite(page, slug, "site");
  await page.goto(`/${slug}/code/site?view=preview&port=${VITE_PORT}`);
  const preview = page.getByRole("region", { name: "Preview", exact: true });
  await expect(preview).toBeVisible({ timeout: 30_000 });
  const cta = page.frameLocator("iframe").locator("#cta");
  await expect(cta).toBeVisible({ timeout: 60_000 });

  // The inspector's button lights up only once the injected client has said hello, which is the
  // proof that the proxy put it there at all.
  const inspect = preview.getByRole("button", { name: "Inspect" });
  await expect(inspect).toBeEnabled({ timeout: 30_000 });
  await inspect.click();
  await expect(inspect).toHaveAttribute("aria-pressed", "true");

  // The page is as wide as the room it is given, which is what a click in it depends on.
  const frame = page.locator("iframe");
  const [room, width] = [
    await frame.evaluate((one) => one.clientWidth),
    await frame
      .contentFrame()
      .locator("body")
      .evaluate(() => innerWidth),
  ];
  expect(width).toBe(room);

  // Click it in the page. The panel says what it is and, because the dev plugin tagged it, where
  // it came from.
  await cta.click();
  const panel = page.getByTestId("inspector-panel");
  await expect(panel.getByTestId("inspector-selection")).toContainText("src/App.tsx:12:5", {
    timeout: 20_000,
  });

  const results = await new AxeBuilder({ page }).analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`),
  ).toEqual([]);

  await panel.getByRole("button", { name: "Use as context" }).click();

  // And a picture of the page, taken by the runner's own browser and attached to the same turn.
  await preview.getByRole("button", { name: "Screenshot" }).click();
  await expect(preview.getByRole("status")).toContainText("Attached.", { timeout: 60_000 });

  // The chip is waiting on the session's composer — without leaving the page, because that is how
  // this is used: the preview on one side, the session on the other.
  // On a phone the session list is a sheet; on a desktop it is already there.
  const newSession = page.getByRole("button", { name: "New session" });
  if (!(await newSession.isVisible())) {
    await page.getByRole("button", { name: "Toggle sidebar" }).click();
  }
  await newSession.click();
  const start = page.getByRole("form", { name: "Start a session" });
  await start.getByLabel("Engine").selectOption("acp");
  await start.getByRole("button", { name: "Start" }).click();
  const pane = page.getByTestId("session-pane");
  await expect(pane.getByTestId("session-status")).toHaveText("Idle", { timeout: 30_000 });
  const chips = pane.getByTestId("context-chips");
  await expect(chips).toContainText("App.tsx", { timeout: 30_000 });
  await expect(chips).toContainText("Screenshot");

  // And the turn it rides on names the file, so the edit lands there and nowhere else.
  const composer = pane
    .getByRole("form", { name: "Message the agent" })
    .getByRole("textbox", { name: "Ask the agent…" });
  await composer.fill("make this primary");
  await composer.press("Enter");
  const log = pane.getByRole("log", { name: "Transcript" });
  await expect(log).toContainText("src/App.tsx", { timeout: 60_000 });
  await expect(pane.getByTestId("session-status")).toHaveText("Idle", { timeout: 60_000 });

  // The proof is the file itself: the agent wrote what was asked into the file the clicked element
  // came from, and into no other.
  expect(await projectFile(page, "src/App.tsx")).toContain("make this primary");
  // Used once: the chip does not ride every turn after it.
  await expect(chips).toHaveCount(0);
});

test("change an element's words and classes in the panel, and they are in its file", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const slug = await newSite(page, "Tweak Nest");
  // What the page is made of is the project's own file as well.
  const source = viteFile("src/card.tsx");
  expect(await projectFile(page, "src/card.tsx", source)).toBe(source);
  await serveVite(page, slug, "site");
  await page.goto(`/${slug}/code/site?view=preview&port=${VITE_PORT}`);
  const preview = page.getByRole("region", { name: "Preview", exact: true });
  await preview.getByLabel("Address").fill("/card.html");
  await preview.getByRole("button", { name: "Go", exact: true }).click();
  const button = page.frameLocator("iframe").getByRole("button");
  await expect(button).toHaveText("Subscribe", { timeout: 60_000 });

  // The shortcut, from inside the page: the pane is what switches on.
  const inspect = preview.getByRole("button", { name: "Inspect" });
  await expect(inspect).toBeEnabled({ timeout: 30_000 });
  await button.focus();
  await page.keyboard.press("Control+Shift+C");
  await expect(inspect).toHaveAttribute("aria-pressed", "true");

  // The element is picked in the tree, without a pointer.
  const panel = page.getByTestId("inspector-panel");
  const row = panel.getByRole("button", { name: "button.p-1 Subscribe" });
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(row).toHaveAttribute("aria-pressed", "true");
  const written = panel.getByRole("button", { name: /^Open src\/card\.tsx:\d+:5$/ });
  await expect(written).toBeVisible();

  const text = panel.getByLabel("Text");
  await expect(text).toHaveValue("Subscribe");
  await text.press("End");
  await text.pressSequentially(" to our list");
  await panel.getByLabel("Classes").press("End");
  await panel.getByLabel("Classes").pressSequentially(" font-bold");
  await expect(button).toHaveText("Subscribe to our list");
  await expect(button).toHaveClass("p-1 font-bold");

  // Perch's screen without the page in it, whose own <main> would be counted as a second one of Perch's.
  const results = await new AxeBuilder({ page }).exclude("iframe").analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" "))}`),
  ).toEqual([]);

  const write = panel.getByRole("button", { name: "Write to source" });
  // A look at another element, and back: what was typed is still there to write.
  await panel.getByRole("button", { name: "h1 Newsletter" }).click();
  await expect(write).toBeDisabled();
  await row.click();
  await expect(text).toHaveValue("Subscribe to our list");
  await write.click();
  await expect(panel.getByTestId("tweak-diff")).toContainText('+      className="p-1 font-bold"');
  await expect(write).toBeDisabled();
  expect(await projectFile(page, "src/card.tsx")).toBe(
    source
      .replace("      Subscribe\n", "      Subscribe to our list\n")
      .replace('"p-1"', '"p-1 font-bold"'),
  );

  // And from there to the file itself.
  await written.click();
  await expect(page.locator(".cm-content")).toContainText("Subscribe to our list");
});
