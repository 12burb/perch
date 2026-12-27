import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { createWorkspace, isMobile, signUp, uniqueEmail } from "./helpers.ts";

/**
 * Task 1.6 (spec §5.1): open a project in Code mode, browse its file tree, edit a TypeScript file
 * in CodeMirror, save it, reload and reopen it (the change persisted on the runner), preview a
 * markdown file and an image, search the project; axe clean at both viewports. The project is
 * uploaded through the UI so the spec needs no network.
 */

// A 1×1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("open, edit, save, and reopen a file; preview markdown and images", async ({ page }, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  const email = uniqueEmail("editor");
  await signUp(page, "Editor Owner", email);
  const slug = await createWorkspace(page, "Editor Nest");
  await page.goto(`/${slug}/code`);

  // An upload project with three files.
  await page.getByLabel("Project name").fill("Notes");
  await page.getByRole("radio", { name: "Upload files" }).check();
  await page.getByLabel("Files", { exact: true }).setInputFiles([
    {
      name: "README.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Notes\n\nHello **world**.\n"),
    },
    {
      name: "app.ts",
      mimeType: "text/typescript",
      buffer: Buffer.from("export const answer = 42;\n"),
    },
    { name: "logo.png", mimeType: "image/png", buffer: PNG },
  ]);
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Uploaded 3 files." })).toBeVisible({
    timeout: 60_000,
  });
  const row = page.getByTestId("project-row").filter({ hasText: "Notes" });
  await expect(row.getByTestId("project-status")).toHaveText("Ready");

  // Into the editor.
  await page.getByRole("link", { name: "Open Notes" }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/code/notes$`));
  await expect(page.getByRole("heading", { level: 1, name: "Notes" })).toBeVisible();
  await expect(page.getByText("No file open")).toBeVisible();

  const openFromTree = async (name: string) => {
    if (mobile) await page.getByRole("button", { name: "Toggle sidebar" }).click();
    const tree = page.getByRole("tree", { name: "Files" });
    await expect(tree).toBeVisible();
    await tree.getByRole("treeitem", { name }).click();
  };

  // Markdown: preview by default, source on request.
  await openFromTree("README.md");
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.getByRole("heading", { level: 1, name: "Notes" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("world");
  // The toggle lives in the breadcrumb bar (the sidebar has a "Previews" section of its own).
  const crumbs = page.getByRole("navigation", { name: "Breadcrumbs" }).locator("..");
  await crumbs.getByRole("button", { name: "Source", exact: true }).click();
  await expect(page.getByTestId("code-editor")).toContainText("# Notes");
  await crumbs.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview).toBeVisible();

  // TypeScript: edit, save with the button, and the tab loses its dirty mark.
  await openFromTree("app.ts");
  const tabs = page.getByRole("tablist", { name: "Open files" });
  await expect(tabs.getByRole("tab", { name: /app\.ts/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("navigation", { name: "Breadcrumbs" })).toContainText("app.ts");
  const editor = page.getByTestId("code-editor");
  await expect(editor).toContainText("answer = 42");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("export const more = 1;");
  await expect(tabs.getByRole("tab", { name: /app\.ts/ })).toContainText("unsaved changes");
  await page.getByRole("button", { name: "Save" }).click();
  // Saving is a round trip through the project's runner, and the notice clears itself two
  // seconds later; five is not enough of a window on a loaded machine.
  await expect(page.getByTestId("editor-notice")).toHaveText("Saved", { timeout: 30_000 });
  await expect(tabs.getByRole("tab", { name: /app\.ts/ })).not.toContainText("unsaved changes");

  const results = await new AxeBuilder({ page }).analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`),
  ).toEqual([]);

  // Reload: the tabs are gone, the file on the runner keeps the edit.
  await page.reload();
  await expect(page.getByText("No file open")).toBeVisible();
  await openFromTree("app.ts");
  await expect(page.getByTestId("code-editor")).toContainText("more = 1");

  // An image previews; search finds the file and opens it at its line.
  await openFromTree("logo.png");
  await expect(page.getByTestId("image-preview")).toBeVisible();
  if (mobile) await page.getByRole("button", { name: "Toggle sidebar" }).click();
  await page.getByLabel("Search files").fill("answer");
  const hit = page.getByTestId("file-search-results").getByRole("button", { name: /app\.ts/ });
  await expect(hit).toBeVisible();
  await hit.click();
  await expect(tabs.getByRole("tab", { name: /app\.ts/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("code-editor")).toContainText("answer = 42");

  // Keyboard on the tab strip: Delete closes the focused tab.
  await tabs.getByRole("tab", { name: /app\.ts/ }).focus();
  await page.keyboard.press("Delete");
  await expect(tabs.getByRole("tab", { name: /app\.ts/ })).toHaveCount(0);
  test.info().annotations.push({ type: "project", description: info.project.name });
});

/** A workspace with one project that holds these files, and the api as the page itself calls it. */
async function projectWith(page: Page, name: string, files: Record<string, Buffer>) {
  await signUp(page, name, uniqueEmail("editor"));
  const slug = await createWorkspace(page, `${name} Nest`);
  const base: string = await page.evaluate(
    async (contents) => {
      const send = (path: string, method: string, body: unknown) =>
        fetch(path, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const mine = await (await fetch("/api/workspaces")).json();
      const ws = `/api/workspaces/${mine.workspaces[0].id}`;
      const made = await (
        await send(`${ws}/projects`, "POST", { name: "Site", key: "site" })
      ).json();
      const project = `${ws}/projects/${made.id}`;
      for (let i = 0; i < 300; i += 1) {
        if ((await (await fetch(project)).json()).status === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      for (const [path, content] of Object.entries(contents)) {
        const res = await send(`${project}/fs/write`, "PUT", { path, content, encoding: "base64" });
        if (!res.ok) throw new Error(`${path}: ${res.status}`);
      }
      return project;
    },
    Object.fromEntries(
      Object.entries(files).map(([path, bytes]) => [path, bytes.toString("base64")]),
    ),
  );
  const read = (path: string): Promise<{ content: string; size: number }> =>
    page.evaluate(async (url) => (await fetch(url)).json(), `${base}/fs/read?path=${path}`);
  const write = (path: string, content: string) =>
    page.evaluate(
      async ([url, body]) => {
        await fetch(url ?? "", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: body ?? "",
        });
      },
      [`${base}/fs/write`, JSON.stringify({ path, content })],
    );
  const open = async (path: string) => {
    await page.goto(`/${slug}/code/site?file=${encodeURIComponent(path)}`);
    await expect(page.getByRole("tab", { name: path.split("/").pop() ?? "" })).toBeVisible({
      timeout: 30_000,
    });
  };
  return { slug, base, read, write, open };
}

const violations = async (page: Page) =>
  (await new AxeBuilder({ page }).analyze()).violations.map(
    (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
  );

test("a file keeps its line endings and its mark, and a save never lands on a newer file", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const windows = "\uFEFFWrite-Host 'à'\r\nexit 0\r\n";
  const at = await projectWith(page, "Careful", { "run.ps1": Buffer.from(windows) });
  await at.open("run.ps1");
  const editor = page.getByTestId("code-editor");
  const tab = page.getByRole("tab", { name: /run\.ps1/ });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(editor).toContainText("exit 0");
  // Opening it is no change to it.
  await expect(tab).not.toContainText("unsaved changes");
  await expect(save).toBeDisabled();

  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("exit 1");
  await expect(tab).toContainText("unsaved changes");
  await page.keyboard.press("Control+s");
  await expect(page.getByTestId("editor-notice")).toHaveText("Saved", { timeout: 30_000 });
  const saved = await at.read("run.ps1");
  expect(saved.content).toBe("Write-Host 'à'\r\nexit 0\r\nexit 1");
  // Three bytes more than its text: the mark is where it was.
  expect(saved.size).toBe(Buffer.byteLength(saved.content) + 3);

  // Something else writes the file while there is typing in the tab.
  await page.keyboard.type(" # mine");
  await at.write("run.ps1", "Write-Host 'à'\r\nexit 2\r\n");
  await page.keyboard.press("Control+s");
  const asks = page.getByRole("dialog", { name: "run.ps1 has changed" });
  await expect(asks).toBeVisible({ timeout: 30_000 });
  expect((await at.read("run.ps1")).content).toContain("exit 2");
  await asks.getByRole("button", { name: "See the difference" }).click();
  await expect(asks.locator('[data-kind="del"]')).toContainText(["exit 2"]);
  await expect(asks.locator('[data-kind="add"]')).toContainText(["exit 0", "exit 1 # mine"]);
  expect(await violations(page)).toEqual([]);
  expect(await asks.evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);

  // Leaving it open changes nothing; taking the other one can be taken back.
  await page.keyboard.press("Escape");
  await expect(asks).toHaveCount(0);
  await expect(tab).toContainText("unsaved changes");
  await page.keyboard.press("Control+s");
  await asks.getByRole("button", { name: "Take the other one" }).click();
  await expect(editor).toContainText("exit 2");
  await expect(tab).not.toContainText("unsaved changes");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+z");
  await expect(editor).toContainText("exit 1 # mine");
  await page.keyboard.press("Control+s");
  await expect(tab).not.toContainText("unsaved changes", { timeout: 30_000 });
  expect((await at.read("run.ps1")).content).toBe("Write-Host 'à'\r\nexit 0\r\nexit 1 # mine");
});

test("a large file that is only shown takes the focus, and the search in it", async ({ page }) => {
  test.setTimeout(180_000);
  // Three bytes a letter, so that two megabytes end inside one.
  const at = await projectWith(page, "Large", {
    "big.log": Buffer.from(`x${"日本語の記録\n".repeat(150_000)}`),
  });
  await at.open("big.log");
  await expect(page.getByText("Only the first part of this large file is shown.")).toBeVisible({
    timeout: 30_000,
  });
  const content = page.getByTestId("code-editor").locator(".cm-content");
  await expect(content).toHaveAttribute("aria-readonly", "true");
  // By keyboard, from the control before it.
  await page.getByRole("button", { name: "Close big.log" }).focus();
  await page.keyboard.press("Tab");
  await expect(content).toBeFocused();
  await page.keyboard.type("nothing");
  await expect(content).not.toContainText("nothing");
  await page.keyboard.press("Control+f");
  await expect(page.getByTestId("code-editor").locator(".cm-search")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});

test("a rendered page looks like one, and its links stay in the project", async ({ page }) => {
  test.setTimeout(180_000);
  const readme = [
    "# Site",
    "",
    "- [Contributing](./CONTRIBUTING.md)",
    "- [Setup](#set-it-up)",
    "- [Docs][1]",
    "",
    "1. one",
    "",
    "![logo](docs/logo.png)",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "`code` &amp; words",
    "",
    ...Array.from({ length: 80 }, () => "More of it.\n"),
    "## Set it up",
    "",
    "```sh",
    `echo ${"long ".repeat(60)}`,
    "```",
    "",
    "[1]: https://docs.example/",
  ].join("\n");
  const at = await projectWith(page, "Prose", {
    "README.md": Buffer.from(readme),
    "CONTRIBUTING.md": Buffer.from("# Contributing\n\nSee [the source](src/app.ts#L2).\n"),
    "src/app.ts": Buffer.from("const one = 1;\nconst two = 2;\n"),
    "docs/logo.png": PNG,
  });
  await at.open("README.md");
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.getByRole("heading", { level: 1, name: "Site" })).toBeVisible();
  const style = (selector: string, property: string) =>
    preview
      .locator(selector)
      .first()
      .evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property);
  const size = async (selector: string) => Number.parseFloat(await style(selector, "font-size"));
  expect(await size("h1")).toBeGreaterThan(await size("h2"));
  expect(await size("h2")).toBeGreaterThan(await size("p"));
  expect(await style("ul", "list-style-type")).toBe("disc");
  expect(await style("ol", "list-style-type")).toBe("decimal");
  expect(await style("a", "text-decoration-line")).toBe("underline");
  expect(await style("td", "border-top-width")).toBe("1px");
  expect(await style("pre", "background-color")).not.toBe("rgba(0, 0, 0, 0)");
  await expect(preview.getByText("code & words")).toBeVisible();
  // The picture is the project's own, and nothing on the page is wider than the page.
  await expect(preview.getByRole("img", { name: "logo" })).toHaveJSProperty("naturalWidth", 1);
  expect(await preview.evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);
  expect(await violations(page)).toEqual([]);

  await expect(preview.getByRole("link", { name: "Docs" })).toHaveAttribute("target", "_blank");
  await preview.getByRole("link", { name: "Setup" }).click();
  await expect(preview.getByRole("heading", { name: "Set it up" })).toBeInViewport();

  // Another file of the project, in the same app: a page loaded afresh would forget this.
  await page.evaluate(() => Object.assign(window, { stillHere: true }));
  await preview.getByRole("link", { name: "Contributing" }).press("Enter");
  await expect(preview.getByRole("heading", { level: 1, name: "Contributing" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible();
  await preview.getByRole("link", { name: "the source" }).click();
  await expect(page.getByTestId("code-editor").locator(".cm-activeLine")).toHaveText(
    "const two = 2;",
  );
  expect(await page.evaluate(() => "stillHere" in window)).toBe(true);
});

test("a project's panes hold what is that project's, also when the browser jumps from one to another", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const at = await projectWith(page, "Jumper", { "README.md": Buffer.from("# Site\n") });
  await page.evaluate(
    async (projects) => {
      const res = await fetch(projects, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Other", key: "other" }),
      });
      const made = await res.json();
      for (let i = 0; i < 300; i += 1) {
        if ((await (await fetch(`${projects}/${made.id}`)).json()).status === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    },
    at.base.slice(0, at.base.lastIndexOf("/")),
  );
  await page.goto(`/${at.slug}/code`);
  await page.getByRole("link", { name: "Open Site" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Site" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "All projects" }).click();
  await page.getByRole("link", { name: "Open Other" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Other" })).toBeVisible();
  await page.getByRole("button", { name: "Toggle drawer" }).click();
  await page.getByRole("tab", { name: "Git" }).click();
  const message = page.getByRole("textbox", { name: "Commit message" });
  await message.fill("about the other one");

  // Two pages at once, as a long press on Back does: no page in between takes the panes away.
  await page.evaluate(() => history.go(-2));
  await expect(page.getByRole("heading", { level: 1, name: "Site" })).toBeVisible();
  await expect(message).toHaveValue("");
});
