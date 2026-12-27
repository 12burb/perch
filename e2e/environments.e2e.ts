import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createWorkspace, signUp, uniqueEmail } from "./helpers.ts";

/**
 * Task 1.3 (spec §3.2): a laptop registers and shows online from a phone. The Environments page mints a
 * connect token, the runner agent starts with it (the real `apps/runner` entrypoint under Bun, standing
 * in for `perch runner connect`), and the page flips to Online without a reload; stopping the agent
 * flips it back; the page passes axe at both viewports. A project can be put on it, and its page says
 * when the machine it is on has gone.
 */

// Playwright runs from the repository root (playwright.config.ts), where the runner sources live.
const root = process.cwd();

test("a laptop registers and shows online from a phone", async ({ page, baseURL }, info) => {
  const email = uniqueEmail("env");
  await signUp(page, "Env Owner", email);
  const slug = await createWorkspace(page, "Env Nest");
  await page.goto(`/${slug}/environments`);
  await expect(page.getByRole("heading", { level: 1, name: "Environments" })).toBeVisible();
  await expect(page.getByText("No environments yet")).toBeVisible();

  await page.getByLabel("Machine name").fill("Laptop");
  await page.getByRole("button", { name: "Connect a machine" }).click();
  const command = (await page.getByTestId("connect-command").textContent()) ?? "";
  const token = /prt_[A-Za-z0-9_-]+/.exec(command)?.[0];
  expect(token, command).toBeTruthy();
  const row = page.getByTestId("runner-row").filter({ hasText: "Laptop" });
  await expect(row.getByTestId("runner-status")).toHaveText("Offline");
  // A machine that is away is told of the day its token ends, while there is time to connect it.
  await expect(row.getByTestId("runner-token")).toContainText("Its token ends on");

  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);

  // The machine: the runner agent with the token, exactly what `perch runner connect` runs.
  const projects = mkdtempSync(join(tmpdir(), "perch-laptop-"));
  const agent = spawn("bun", ["apps/runner/src/main.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PERCH_API_URL: (baseURL ?? "http://127.0.0.1:3999").replace("perch.localhost", "127.0.0.1"),
      PERCH_RUNNER_TOKEN: token ?? "",
      PERCH_RUNNER_NAME: "Laptop",
      PERCH_RUNNER_KIND: "local",
      // The image's default is a volume; the command puts them in the person's own directory.
      PERCH_PROJECTS_DIR: projects,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const agentOutput: string[] = [];
  agent.stdout.on("data", (chunk: Buffer) => agentOutput.push(chunk.toString()));
  agent.stderr.on("data", (chunk: Buffer) => agentOutput.push(chunk.toString()));
  try {
    // Live over the workspace topic: no reload.
    await expect(row.getByTestId("runner-status"), agentOutput.join("")).toHaveText("Online", {
      timeout: 20_000,
    });
    await expect(row).toContainText(process.platform);
    await expect(row.getByTestId("runner-token")).toHaveCount(0);

    // A project goes to the workspace's runner unless this machine is chosen for it (ADR-0205), by
    // keyboard as well as by mouse; the list then says where it is, and it opens like any other.
    await page.goto(`/${slug}/code`);
    const where = page.getByRole("combobox", { name: "Runs on" });
    await expect(where).toHaveValue("");
    await expect(where.locator("option")).toHaveText(["The workspace's runner", "Laptop"]);
    await where.focus();
    await page.keyboard.press("End");
    await expect(where.locator("option:checked")).toHaveText("Laptop");
    expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
    await page.getByLabel("Project name").fill("On my desk");
    await page.getByRole("button", { name: "Create project" }).click();
    const project = page.getByTestId("project-row").filter({ hasText: "On my desk" });
    await expect(project.getByTestId("project-status")).toHaveText("Ready", { timeout: 20_000 });
    await expect(project.getByTestId("project-machine")).toHaveText("on Laptop");
    await project.getByRole("link", { name: "Open On my desk" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "On my desk" })).toBeVisible();
    await expect(page.getByTestId("runner-notice")).toHaveCount(0);
  } finally {
    agent.kill("SIGTERM");
  }
  // Away with its files: the page says so, and nothing is looked for anywhere else.
  await expect(page.getByTestId("runner-notice")).toContainText("on Laptop, which is offline", {
    timeout: 20_000,
  });
  expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
  await page.goto(`/${slug}/environments`);
  await expect(row.getByTestId("runner-status")).toHaveText("Offline", { timeout: 20_000 });

  // Removing revokes the token; the row goes.
  await page.getByRole("button", { name: "Remove Laptop" }).click();
  const asked = page.getByRole("dialog", { name: "Remove Laptop?" });
  await asked.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("No environments yet")).toBeVisible();
  rmSync(projects, { recursive: true, force: true });
  test.info().annotations.push({ type: "project", description: info.project.name });
});
